import { assertTradeWasm } from "./trade-v2";
import { Address, rpc, xdr, type Transaction } from "@stellar/stellar-sdk";
import { rpcPool, rpcServer } from "./clients";
import type { AssembledTransaction } from "@stellar/stellar-sdk/contract";
import {
  describeError,
  describeSubmission,
  UserFacingError,
  type ErrorContract,
  type TxDescribedError,
} from "./errors";
import { RESUBMIT_EXHAUSTED, sendWithRetry, sleep } from "./resubmit";
import { describeFailedTransaction, decodeFailedTransaction } from "./tx-failure";
import type { TrackedTx } from "./tx-tracker-core";
import { integrityMonitor } from "./integrity-monitor";
import type { TransactionDeadline } from "./deadline";

const SUPERSEDED_MESSAGE = "This signature was replaced by a newer request and was not submitted.";

/** Wall-clock cap on confirmation polling, whatever the RPC does. */
export const TX_POLL_MAX_MS = 300_000;
/** Consecutive read errors before polling moves to another healthy endpoint. */
export const TX_POLL_FAILOVER_AFTER = 3;
/** A single read that hangs longer than this counts as an error. */
const TX_POLL_REQUEST_TIMEOUT_MS = 10_000;

/** Resolves with the tracker's terminal record for a hash. */
export type AwaitTracked = (hash: string, signal: AbortSignal) => Promise<TrackedTx>;

export interface TxResult<T> {
  /** Undefined when the tracker confirmed the transaction after a handoff. */
  value: T;
  txHash: string;
  ledger: number;
}

const abortedError = () => new UserFacingError({ kind: "unknown", message: "Transaction monitoring was aborted." });

export const monitoringDetached = () =>
  new UserFacingError({
    kind: "unknown",
    code: "MONITORING_DETACHED",
    message: "Monitoring stopped before this transaction was confirmed.",
  });

const confirmationUnknown: TxDescribedError = {
  kind: "network",
  code: "CONFIRMATION_UNKNOWN",
  submission: "not-found-after-timeout",
  message: "We couldn't confirm this transaction. It may still land; it stays in your pending list.",
};

/** Rejects if `work` outlives `ms` or the signal aborts. */
function bounded<V>(work: Promise<V>, ms: number, signal: AbortSignal): Promise<V> {
  return new Promise((resolve, reject) => {
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      finish();
    };
    const stop = () => settle(() => reject(new Error("Stellar RPC request timed out")));
    const timer = setTimeout(stop, ms);
    signal.addEventListener("abort", stop);
    work.then(
      (value) => settle(() => resolve(value)),
      (error) => settle(() => reject(error)),
    );
  });
}

/** A healthy endpoint other than the current and pinned ones. Reads only: getTransaction is idempotent. */
function failoverServer(current: rpc.Server): rpc.Server | null {
  const pool = rpcPool();
  if (!pool) return null;
  const href = (url: string) => new URL(url).href;
  const pinned = pool.pinnedUrl();
  const skip = new Set([current.serverURL?.href, pinned ? href(pinned) : undefined]);
  const next = pool.stats().find((s) => s.state === "healthy" && !skip.has(href(s.url)));
  return next ? rpcServer(next.url) : null;
}

export type { TxDescribedError };

export type TxCheck =
  | { kind: "success"; ledger: number; envelope: xdr.TransactionEnvelope; returnValue?: xdr.ScVal }
  | { kind: "failed"; resultCode: string }
  | { kind: "not-found" };

export async function checkTransaction(hash: string): Promise<TxCheck> {
  const result = await rpcServer().getTransaction(hash);
  if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    return { kind: "success", ledger: result.ledger, envelope: result.envelopeXdr, returnValue: result.returnValue };
  }
  if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
    const decoded = decodeFailedTransaction(result);
    return { kind: "failed", resultCode: decoded.innerResultCode ?? decoded.resultCode };
  }
  return { kind: "not-found" };
}

/** Only a single contract invocation can be reconciled as a copy buy. */
export function decodeInvoke(envelope: xdr.TransactionEnvelope): { contractId: string; fn: string; args: xdr.ScVal[] } | null {
  try {
    const operations = envelope.switch().name === "envelopeTypeTx" ? envelope.v1().tx().operations() :
      envelope.switch().name === "envelopeTypeTxFeeBump" ? envelope.feeBump().tx().innerTx().v1().tx().operations() : [];
    if (operations.length !== 1 || operations[0].body().switch().name !== "invokeHostFunction") return null;
    const host = operations[0].body().invokeHostFunctionOp().hostFunction();
    if (host.switch().name !== "hostFunctionTypeInvokeContract") return null;
    const invoke = host.invokeContract();
    return { contractId: Address.fromScAddress(invoke.contractAddress()).toString(), fn: invoke.functionName().toString(), args: invoke.args() };
  } catch { return null; }
}

export type TxPhase =
  | { name: "building" }
  | { name: "simulating" }
  | { name: "awaiting-signature"; deadline?: TransactionDeadline; retry?: "stale-sequence" }
  | { name: "submitting"; hash: string; retrying?: { attempt: number; nextAt: number } }
  | { name: "pending"; hash: string; sentAt: number; attempts: number }
  | { name: "stuck"; hash: string; sinceLedger: number; suggestedFee: bigint }
  | { name: "confirmed"; hash: string; ledger: number; returnValue?: xdr.ScVal }
  | { name: "confirmed-undecoded"; hash: string; ledger: number }
  | { name: "failed"; hash: string | null; error: TxDescribedError }
  | { name: "expired"; hash: string; lastLedgerSeen: number };

/**
 * The value of a simulated call. Contract `Result`s are unwrapped; failures
 * become a UserFacingError named from the simulation's "Error(Contract, #N)".
 */
export function simulated<T>(tx: AssembledTransaction<unknown>, contract: ErrorContract = "marketCore"): T {
  const sim = tx.simulation as { error?: string; events?: unknown[] } | undefined;
  // Events name the failing contract, e.g. a token called by the target.
  const context = { contract, simulation: { error: sim?.error, events: sim?.events } };
  let raw: unknown;
  try {
    raw = tx.result;
  } catch (err) {
    throw new UserFacingError(describeError(`${sim?.error ?? ""} ${String(err)}`, context), err);
  }
  if (raw && typeof raw === "object" && "isOk" in raw && typeof (raw as { isOk: unknown }).isOk === "function") {
    const result = raw as { isOk(): boolean; unwrap(): T };
    if (!result.isOk()) throw new UserFacingError(describeError(`${sim?.error ?? ""}`, context), raw);
    return result.unwrap();
  }
  return raw as T;
}

export class TxLifecycle<T> {
  private phase: TxPhase = { name: "building" };
  private listeners = new Set<() => void>();
  /** Aborted by abort(): stops resubmission and polling. */
  private cancel = new AbortController();
  /** Aborted by abort() or handoff(): stops polling only. */
  private wake = new AbortController();
  private awaitTracked?: AwaitTracked;
  private retryNotice?: "stale-sequence";
  /** Incremented per signing attempt; a signature from a superseded attempt is never submitted. */
  private attempt = 0;
  private readonly getServer: () => rpc.Server;
  private readonly contract: ErrorContract;
  private readonly pollIntervalMs: number;
  private readonly maxPollMs: number;
  private readonly onHash?: (hash: string) => void;

  constructor(opts: {
    /** A server, or a getter so each run uses the pool's (pinned) endpoint. */
    server: rpc.Server | (() => rpc.Server);
    contract: ErrorContract;
    pollIntervalMs?: number;
    maxPollMs?: number;
    onHash?: (hash: string) => void;
  }) {
    const server = opts.server;
    this.getServer = typeof server === "function" ? server : () => server;
    this.contract = opts.contract;
    this.pollIntervalMs = opts.pollIntervalMs ?? 1000;
    this.maxPollMs = opts.maxPollMs ?? TX_POLL_MAX_MS;
    this.onHash = opts.onHash;
  }

  getSnapshot = (): TxPhase => {
    return this.phase;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private setPhase(newPhase: TxPhase) {
    this.phase = newPhase;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore listener errors
      }
    }
  }

  /** Marks the next signature request as a rebuild, so the UI can explain the second wallet prompt. */
  setRetryNotice(reason?: "stale-sequence"): void {
    this.retryNotice = reason;
  }

  /** Invalidates the signature still pending in the wallet (e.g. "Need more time"). */
  supersedeSigning(): void {
    this.attempt++;
  }

  /** Explicit cancellation. */
  abort(): void {
    this.cancel.abort();
    this.wake.abort();
  }

  /**
   * The owning component went away: stop polling here and let the tracker
   * confirm. A run that has not submitted yet is rejected instead.
   */
  handoff(awaitTracked: AwaitTracked): void {
    this.awaitTracked = awaitTracked;
    this.wake.abort();
  }

  private reset(): void {
    this.cancel = new AbortController();
    this.wake = new AbortController();
    this.awaitTracked = undefined;
  }

  async run(
    tx: AssembledTransaction<T>,
    parse: (v: xdr.ScVal | undefined) => T,
    onHash?: (hash: string) => void,
    beforeSubmit?: () => void | Promise<void>,
    /** Called immediately before the wallet prompt opens (analytics, issue #125). */
    onPrompt?: () => void,
    /** Deadline the transaction was built with; shown as a countdown while signing. */
    deadline?: TransactionDeadline,
    expectWasm?: string,
  ): Promise<TxResult<T>> {
    this.reset();
    // 1. Simulating
    this.setPhase({ name: "simulating" });
    try {
      simulated(tx, this.contract);
    } catch (err) {
      const described: TxDescribedError =
        err instanceof UserFacingError ? err.described : describeError(err, this.contract);
      this.setPhase({ name: "failed", hash: null, error: described });
      if (err instanceof UserFacingError) throw err;
      throw new UserFacingError(described, err);
    }

    // 1.5 Pre-sign integrity freshness check
    try {
      const integritySnapshot = await integrityMonitor.ensureFresh();
      if (expectWasm) assertTradeWasm(integritySnapshot.executables.marketCore, expectWasm);
      if (integritySnapshot.status === "failed") {
        const described: TxDescribedError = {
          kind: "contract",
          message: "This app is out of date with the deployed contracts. Trading is disabled until it's updated.",
        };
        this.setPhase({ name: "failed", hash: null, error: described });
        throw new UserFacingError(described);
      }
    } catch (err) {
      if (err instanceof UserFacingError) throw err;
    }

    // 2. Awaiting signature
    const attempt = ++this.attempt;
    this.setPhase({ name: "awaiting-signature", deadline, retry: this.retryNotice });
    try {
      onPrompt?.();
      await tx.sign();
      await beforeSubmit?.();
    } catch (err) {
      if (attempt !== this.attempt) throw new UserFacingError({ kind: "unknown", message: SUPERSEDED_MESSAGE }, err);
      const described: TxDescribedError = describeError(err, this.contract);
      this.setPhase({ name: "failed", hash: null, error: described });
      throw new UserFacingError(described, err);
    }

    if (attempt !== this.attempt) {
      throw new UserFacingError({ kind: "unknown", message: SUPERSEDED_MESSAGE });
    }

    if (this.awaitTracked) throw monitoringDetached();
    if (this.cancel.signal.aborted) throw abortedError();

    const signed = (tx as unknown as { signed?: Transaction }).signed;
    if (!signed) {
      const error: TxDescribedError = {
        kind: "unknown",
        message: "Signing succeeded but no signed transaction was found.",
      };
      this.setPhase({ name: "failed", hash: null, error });
      throw new UserFacingError(error);
    }

    const hash = signed.hash().toString("hex").toLowerCase();
    this.onHash?.(hash);
    onHash?.(hash);

    // 3. Submitting, then 4. confirming
    await this.broadcast(signed, hash);
    return this.poll(signed, hash, parse);
  }

  /**
   * Submit a pre-signed transaction envelope (e.g. multisig) and confirm it
   * with the same resubmission and polling rules as run().
   */
  async submitSigned(
    signed: Transaction,
    parse: (returnValue?: xdr.ScVal) => T = () => undefined as unknown as T,
    onHash?: (hash: string) => void,
  ): Promise<TxResult<T>> {
    this.reset();
    const hash = signed.hash().toString("hex").toLowerCase();
    this.onHash?.(hash);
    onHash?.(hash);
    await this.broadcast(signed, hash);
    return this.poll(signed, hash, parse);
  }

  private fail(hash: string, error: TxDescribedError, original?: unknown): UserFacingError {
    this.setPhase({ name: "failed", hash, error });
    return new UserFacingError(error, original);
  }

  /** Resolves once the network accepts the envelope (PENDING or DUPLICATE). */
  private async broadcast(signed: Transaction, hash: string): Promise<void> {
    this.setPhase({ name: "submitting", hash });
    let res: rpc.Api.SendTransactionResponse;
    try {
      res = await sendWithRetry(this.getServer(), signed, {
        signal: this.cancel.signal,
        onRetry: (attempt, nextAt) => this.setPhase({ name: "submitting", hash, retrying: { attempt, nextAt } }),
      });
    } catch (err) {
      throw this.fail(hash, { ...describeError(err, this.contract), submission: "rejected-by-network" }, err);
    }
    if (res.status === "TRY_AGAIN_LATER") {
      if (this.cancel.signal.aborted) throw abortedError();
      throw this.fail(hash, RESUBMIT_EXHAUSTED, res);
    }
    if (res.status === "ERROR") throw this.fail(hash, describeSubmission(res, this.contract), res);
  }

  /**
   * Polls until a terminal status, ledger-time expiry, the wall-clock cap,
   * abort or handoff. O(1) space; request count is bounded by the cap.
   */
  private async poll(signed: Transaction, hash: string, parse: (v: xdr.ScVal | undefined) => T): Promise<TxResult<T>> {
    const maxTime = BigInt(signed.timeBounds?.maxTime ?? 0);
    const sentAt = Date.now();
    const startedAt = performance.now();
    const remaining = () => this.maxPollMs - (performance.now() - startedAt);
    let delayMs = this.pollIntervalMs;
    let attempts = 0;
    let errors = 0;
    let maxLedgerSeen = 0;
    let failover: rpc.Server | null = null;
    this.setPhase({ name: "pending", hash, sentAt, attempts });

    for (;;) {
      await sleep(Math.max(0, Math.min(delayMs, remaining())), this.wake.signal);
      if (this.cancel.signal.aborted) throw abortedError();
      if (this.awaitTracked) return this.settleFromTracker(this.awaitTracked, hash, remaining());
      attempts++;
      delayMs = Math.min(Math.floor(delayMs * 1.5), 5000);

      let res: rpc.Api.GetTransactionResponse | undefined;
      const server = failover ?? this.getServer();
      try {
        const timeoutMs = Math.min(TX_POLL_REQUEST_TIMEOUT_MS, Math.max(remaining(), 1000));
        res = await bounded(server.getTransaction(hash), timeoutMs, this.wake.signal);
        errors = 0;
      } catch (err) {
        if (this.wake.signal.aborted) continue;
        const described = describeError(err, this.contract);
        // Every endpoint would refuse after a network change, so don't retry.
        if (described.kind === "wrong-network") throw this.fail(hash, described, err);
        if (++errors >= TX_POLL_FAILOVER_AFTER) {
          const next = failoverServer(server);
          if (next) {
            failover = next;
            errors = 0;
          }
        }
      }

      if (res?.status === "SUCCESS") return this.confirm(res, hash, parse);
      if (res?.status === "FAILED") {
        throw this.fail(hash, describeFailedTransaction(res, { contract: this.contract }), res);
      }
      if (res?.status === "NOT_FOUND") {
        this.setPhase({ name: "pending", hash, sentAt, attempts });
        const ledger = res.latestLedger ?? 0;
        // A node behind one we already heard from can't prove the transaction is missing.
        if (ledger >= maxLedgerSeen) {
          maxLedgerSeen = ledger;
          const closeTime = res.latestLedgerCloseTime;
          if (maxTime > 0n && closeTime !== undefined && BigInt(closeTime) > maxTime) {
            this.setPhase({ name: "expired", hash, lastLedgerSeen: ledger });
            const expired: TxDescribedError = {
              kind: "expired",
              submission: "not-found-after-timeout",
              message: "Transaction expired before reaching a ledger.",
            };
            throw new UserFacingError(expired, res);
          }
        }
      }
      if (remaining() <= 0) throw this.fail(hash, confirmationUnknown);
    }
  }

  private confirm(
    res: rpc.Api.GetSuccessfulTransactionResponse,
    hash: string,
    parse: (v: xdr.ScVal | undefined) => T,
  ): TxResult<T> {
    const ledger = res.ledger ?? res.latestLedger;
    let value: T;
    try {
      value = parse(res.returnValue);
    } catch (error) {
      this.setPhase({ name: "confirmed-undecoded", hash, ledger });
      throw new UserFacingError(
        {
          kind: "unknown",
          code: "RETURN_UNDECODED",
          message: "The transaction confirmed, but its returned amount could not be decoded. Refresh your balance.",
        },
        error,
      );
    }
    this.setPhase({ name: "confirmed", hash, ledger, returnValue: res.returnValue });
    return { value, txHash: hash, ledger };
  }

  private async settleFromTracker(awaitTracked: AwaitTracked, hash: string, ms: number): Promise<TxResult<T>> {
    const waiter = new AbortController();
    let record: TrackedTx;
    try {
      record = await bounded(awaitTracked(hash, waiter.signal), Math.max(ms, 0), this.cancel.signal);
    } catch (err) {
      if (this.cancel.signal.aborted) throw abortedError();
      if (err instanceof UserFacingError) throw err;
      throw this.fail(hash, confirmationUnknown, err);
    } finally {
      waiter.abort();
    }
    if (record.state === "confirmed") {
      // The tracker does not decode return values; callers must treat `value` as optional.
      return { value: undefined as T, txHash: hash, ledger: record.ledger ?? 0 };
    }
    const error = record.error as TxDescribedError;
    throw this.fail(
      hash,
      record.state === "expired"
        ? { ...error, submission: "not-found-after-timeout" }
        : { ...error, submission: "failed-on-chain" },
      record,
    );
  }
}
