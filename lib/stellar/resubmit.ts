import type { FeeBumpTransaction, rpc, Transaction } from "@stellar/stellar-sdk";
import type { TxDescribedError } from "./errors";
import { fetchLatestLedger } from "./ledger-clock";

/** Stop retrying this many seconds (ledger time) before the envelope expires. */
export const RESUBMIT_MARGIN_S = 5;
/** Retry budget for envelopes without a maxTime. */
export const RESUBMIT_MAX_MS = 30_000;
const BACKOFF_MS = [1_000, 2_000, 3_000, 5_000] as const;

export const RESUBMIT_EXHAUSTED: TxDescribedError = {
  kind: "submission",
  errorCode: "kind.submission-exhausted",
  submission: "try-again-later",
  code: "TRY_AGAIN_LATER_EXHAUSTED",
  message: "The network stayed busy until this transaction's window closed. It was not accepted; you can safely sign again.",
};

export interface ResubmitOptions {
  signal?: AbortSignal;
  onRetry?: (attempt: number, nextAt: number) => void;
  /** Override for tests. */
  ledgerNow?: () => Promise<number>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Waits `ms`, or until the signal aborts. Never rejects: callers check the signal. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

function maxTimeOf(tx: Transaction | FeeBumpTransaction): number | null {
  const inner = "innerTransaction" in tx ? tx.innerTransaction : tx;
  const maxTime = Number(inner.timeBounds?.maxTime ?? 0);
  return Number.isFinite(maxTime) && maxTime > 0 ? maxTime : null;
}

/**
 * Sends one signed envelope, resending that same object while Core answers
 * TRY_AGAIN_LATER. Returns the first other status, or the last TRY_AGAIN_LATER
 * once the deadline passes. Thrown errors are not retried here.
 */
export async function sendWithRetry(
  server: Pick<rpc.Server, "sendTransaction">,
  tx: Transaction | FeeBumpTransaction,
  opts: ResubmitOptions = {},
): Promise<rpc.Api.SendTransactionResponse> {
  const maxTime = maxTimeOf(tx);
  const startedAt = Date.now();
  const ledgerNow = opts.ledgerNow ?? (async () => (await fetchLatestLedger()).closeTime);
  const wait = opts.sleep ?? sleep;

  for (let attempt = 0; ; attempt++) {
    const res = await server.sendTransaction(tx);
    if (res.status !== "TRY_AGAIN_LATER") return res;
    const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
    // An unreadable ledger clock counts as past the deadline (fail closed).
    const expired = maxTime !== null
      ? (await ledgerNow().catch(() => Infinity)) + delay / 1000 >= maxTime - RESUBMIT_MARGIN_S
      : Date.now() + delay - startedAt >= RESUBMIT_MAX_MS;
    if (expired || opts.signal?.aborted) return res;
    opts.onRetry?.(attempt + 1, Date.now() + delay);
    await wait(delay, opts.signal);
    if (opts.signal?.aborted) return res;
  }
}
