import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrKey, xdr, type rpc } from "@stellar/stellar-sdk";
import type { AssembledTransaction } from "@stellar/stellar-sdk/contract";
import { rpcPool, rpcServer } from "../clients";
import { CONTRACTS } from "../config";
import { fetchLatestLedger } from "../ledger-clock";
import { checkTransaction, TX_POLL_MAX_MS, TxLifecycle, type TxPhase } from "../tx-lifecycle";

vi.mock("../clients", async (original) => ({
  ...(await original<typeof import("../clients")>()),
  rpcPool: vi.fn(() => null),
  rpcServer: vi.fn(),
}));
vi.mock("../ledger-clock", async (original) => ({
  ...(await original<typeof import("../ledger-clock")>()),
  fetchLatestLedger: vi.fn(async () => ({ sequence: 1, closeTime: 0 })),
}));

function makeFakeTx(opts: {
  hashHex?: string;
  maxTime?: number;
  simResult?: unknown;
  signError?: Error;
}) {
  const hash = Buffer.from(opts.hashHex ?? "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", "hex");
  return {
    result: opts.simResult ?? 100n,
    simulation: {},
    sign: async () => {
      if (opts.signError) throw opts.signError;
    },
    signed: {
      hash: () => hash,
      timeBounds: opts.maxTime ? { maxTime: opts.maxTime } : undefined,
    },
  } as unknown as AssembledTransaction<bigint>;
}

function failedSlippage() {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/errors/get-tx-failed-slippage.json", import.meta.url), "utf8"));
  return {
    status: "FAILED",
    resultXdr: xdr.TransactionResult.fromXDR(fixture.resultXdr, "base64"),
    resultMetaXdr: xdr.TransactionMeta.fromXDR(fixture.resultMetaXdr, "base64"),
  };
}

describe("TxLifecycle", () => {
  it("emits phases in order for a successful buy and exposes hash from submitting onwards", async () => {
    const phases: TxPhase[] = [];
    const hashHex = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

    const fakeServer = {
      sendTransaction: vi.fn().mockResolvedValue({ status: "PENDING" }),
      getTransaction: vi.fn().mockResolvedValue({
        status: "SUCCESS",
        ledger: 1234,
        returnValue: undefined,
      }),
    };

    const runner = new TxLifecycle<bigint>({
      server: fakeServer as unknown as rpc.Server,
      contract: "marketCore",
      pollIntervalMs: 1,
    });

    runner.subscribe(() => {
      phases.push(runner.getSnapshot());
    });

    const tx = makeFakeTx({ hashHex });
    const result = await runner.run(tx, () => 500n);

    expect(result.value).toBe(500n);
    expect(result.txHash).toBe(hashHex);

    const phaseNames = phases.map((p) => p.name);
    expect(phaseNames).toEqual(["simulating", "awaiting-signature", "submitting", "pending", "confirmed"]);

    // Hash is present from submitting onwards
    const submitting = phases.find((p) => p.name === "submitting");
    expect((submitting as { hash: string }).hash).toBe(hashHex);

    const pending = phases.find((p) => p.name === "pending");
    expect((pending as { hash: string }).hash).toBe(hashHex);

    const confirmed = phases.find((p) => p.name === "confirmed");
    expect((confirmed as { hash: string }).hash).toBe(hashHex);
  });

  it("treats DUPLICATE as pending and polls the same hash", async () => {
    const fakeServer = {
      sendTransaction: vi.fn().mockResolvedValue({ status: "DUPLICATE" }),
      getTransaction: vi.fn().mockResolvedValue({
        status: "SUCCESS",
        ledger: 99,
        returnValue: undefined,
      }),
    };

    const runner = new TxLifecycle({
      server: fakeServer as unknown as rpc.Server,
      contract: "marketCore",
      pollIntervalMs: 1,
    });

    const tx = makeFakeTx({});
    const res = await runner.run(tx, () => 42n);
    expect(res.value).toBe(42n);
    expect(fakeServer.getTransaction).toHaveBeenCalled();
  });

  it("maps ERROR txBadSeq and txInsufficientFee result codes", async () => {
    const makeServer = (arm: () => xdr.TransactionResultResult) => ({
      sendTransaction: vi.fn().mockResolvedValue({
        status: "ERROR",
        errorResult: new xdr.TransactionResult({
          feeCharged: xdr.Int64.fromString("0"),
          result: arm(),
          ext: new xdr.TransactionResultExt(0),
        }),
      }),
    });

    const badSeqServer = makeServer(() => xdr.TransactionResultResult.txBadSeq());
    const runner1 = new TxLifecycle({
      server: badSeqServer as unknown as rpc.Server,
      contract: "marketCore",
    });
    await expect(runner1.run(makeFakeTx({}), () => null)).rejects.toThrow();
    expect(runner1.getSnapshot()).toMatchObject({
      name: "failed",
      error: { resultCode: "txBadSeq" },
    });

    const lowFeeServer = makeServer(() => xdr.TransactionResultResult.txInsufficientFee());
    const runner2 = new TxLifecycle({
      server: lowFeeServer as unknown as rpc.Server,
      contract: "marketCore",
    });
    await expect(runner2.run(makeFakeTx({}), () => null)).rejects.toThrow();
    expect(runner2.getSnapshot()).toMatchObject({
      name: "failed",
      error: { resultCode: "txInsufficientFee" },
    });
  });

  it("maps FAILED with Error(Contract, #12) to SlippageExceeded", async () => {
    const fakeServer = {
      sendTransaction: vi.fn().mockResolvedValue({ status: "PENDING" }),
      getTransaction: vi.fn().mockResolvedValue(failedSlippage()),
    };

    const runner = new TxLifecycle({
      server: fakeServer as unknown as rpc.Server,
      contract: "marketCore",
      pollIntervalMs: 1,
    });

    await expect(runner.run(makeFakeTx({}), () => null)).rejects.toThrow();
    const snapshot = runner.getSnapshot();
    expect(snapshot.name).toBe("failed");
    if (snapshot.name === "failed") {
      expect(snapshot.error.code).toBe("SlippageExceeded");
      expect(snapshot.error.submission).toBe("failed-on-chain");
    }
  });

  it("keeps polling through NOT_FOUND then confirms", async () => {
    let callCount = 0;
    const fakeServer = {
      sendTransaction: vi.fn().mockResolvedValue({ status: "PENDING" }),
      getTransaction: vi.fn().mockImplementation(async () => {
        callCount++;
        if (callCount < 3) {
          return { status: "NOT_FOUND", latestLedger: 10, latestLedgerCloseTime: 1000 };
        }
        return { status: "SUCCESS", ledger: 11, returnValue: undefined };
      }),
    };

    const runner = new TxLifecycle({
      server: fakeServer as unknown as rpc.Server,
      contract: "marketCore",
      pollIntervalMs: 1,
    });

    const res = await runner.run(makeFakeTx({}), () => 77n);
    expect(res.value).toBe(77n);
    expect(callCount).toBe(3);
  });

  it("emits expired using latestLedgerCloseTime, not Date.now", async () => {
    const fakeServer = {
      sendTransaction: vi.fn().mockResolvedValue({ status: "PENDING" }),
      getTransaction: vi.fn().mockResolvedValue({
        status: "NOT_FOUND",
        latestLedger: 50,
        latestLedgerCloseTime: 2000, // beyond maxTime 1500
      }),
    };

    const runner = new TxLifecycle({
      server: fakeServer as unknown as rpc.Server,
      contract: "marketCore",
      pollIntervalMs: 1,
    });

    const tx = makeFakeTx({ maxTime: 1500 });
    await expect(runner.run(tx, () => null)).rejects.toThrow();

    const snapshot = runner.getSnapshot();
    expect(snapshot.name).toBe("expired");
    if (snapshot.name === "expired") {
      expect(snapshot.lastLedgerSeen).toBe(50);
    }
  });

  it("wallet rejection yields failed with kind rejected and null hash", async () => {
    const fakeServer = {
      sendTransaction: vi.fn(),
    };

    const runner = new TxLifecycle({
      server: fakeServer as unknown as rpc.Server,
      contract: "marketCore",
    });

    const tx = makeFakeTx({
      signError: new Error("User declined transaction"),
    });

    await expect(runner.run(tx, () => null)).rejects.toThrow();
    const snapshot = runner.getSnapshot();
    expect(snapshot.name).toBe("failed");
    if (snapshot.name === "failed") {
      expect(snapshot.hash).toBeNull();
      expect(snapshot.error.kind).toBe("rejected");
    }
  });

  it("calls onPrompt immediately before the wallet opens (issue #125)", async () => {
    const order: string[] = [];
    const fakeServer = { sendTransaction: vi.fn() };
    const runner = new TxLifecycle({
      server: fakeServer as unknown as rpc.Server,
      contract: "marketCore",
    });

    const hash = Buffer.alloc(32, 7);
    const tx = {
      result: 1n,
      simulation: {},
      sign: async () => {
        order.push("sign");
        throw new Error("User declined transaction");
      },
      signed: { hash: () => hash },
    } as unknown as AssembledTransaction<bigint>;

    // Rejection after the prompt proves onPrompt ran inside step 2 and that
    // submission was never reached.
    await expect(runner.run(tx, () => 1n, undefined, undefined, () => order.push("prompt"))).rejects.toThrow();
    expect(order).toEqual(["prompt", "sign"]);
    expect(fakeServer.sendTransaction).not.toHaveBeenCalled();
  });

  it("unsubscribe stops notifications but run() still resolves", async () => {
    const notifications: TxPhase[] = [];
    const fakeServer = {
      sendTransaction: vi.fn().mockResolvedValue({ status: "PENDING" }),
      getTransaction: vi.fn().mockResolvedValue({
        status: "SUCCESS",
        ledger: 10,
        returnValue: undefined,
      }),
    };

    const runner = new TxLifecycle({
      server: fakeServer as unknown as rpc.Server,
      contract: "marketCore",
      pollIntervalMs: 1,
    });

    const unsub = runner.subscribe(() => {
      notifications.push(runner.getSnapshot());
    });

    // Unsubscribe immediately
    unsub();

    const res = await runner.run(makeFakeTx({}), () => 123n);
    expect(res.value).toBe(123n);
    // notifications array received 0 updates after unsubscription
    expect(notifications.length).toBe(0);
    expect(runner.getSnapshot().name).toBe("confirmed");
  });
});

const notFound = (latestLedger: number, closeTime?: number) => ({
  status: "NOT_FOUND",
  latestLedger,
  latestLedgerCloseTime: closeTime,
});
const success = { status: "SUCCESS", ledger: 11, returnValue: undefined };

function setup(getTransaction: ReturnType<typeof vi.fn>, sendStatuses: string[] = ["PENDING"]) {
  const sendTransaction = vi.fn();
  for (const status of sendStatuses) sendTransaction.mockResolvedValueOnce({ status });
  sendTransaction.mockResolvedValue({ status: sendStatuses.at(-1) });
  const server = { sendTransaction, getTransaction, serverURL: new URL("https://pinned.test") };
  const runner = new TxLifecycle<bigint>({ server: server as unknown as rpc.Server, contract: "marketCore" });
  const phases: TxPhase[] = [];
  runner.subscribe(() => phases.push(runner.getSnapshot()));
  return { runner, phases, sendTransaction, getTransaction };
}

/** Runs to settlement under fake timers, returning the value or the thrown error. */
async function settle<V>(run: Promise<V>, ms = TX_POLL_MAX_MS + 15_000): Promise<V | { described: Record<string, unknown> }> {
  const outcome = run.catch((error) => error);
  await vi.advanceTimersByTimeAsync(ms);
  return outcome;
}

describe("TxLifecycle resubmission and poll hardening", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(rpcPool).mockReturnValue(null);
  });

  it("resubmits the same envelope on TRY_AGAIN_LATER and confirms", async () => {
    const { runner, phases, sendTransaction } = setup(vi.fn().mockResolvedValue(success), ["TRY_AGAIN_LATER", "PENDING"]);
    const result = await settle(runner.run(makeFakeTx({}), () => 5n));
    expect(result).toMatchObject({ value: 5n });
    expect(sendTransaction.mock.calls[0][0]).toBe(sendTransaction.mock.calls[1][0]);
    expect(phases).toContainEqual(expect.objectContaining({ name: "submitting", retrying: expect.objectContaining({ attempt: 1 }) }));
  });

  it("reports exhaustion once the window closes", async () => {
    vi.mocked(fetchLatestLedger).mockResolvedValueOnce({ sequence: 1, closeTime: 1_495 });
    const { runner } = setup(vi.fn(), ["TRY_AGAIN_LATER"]);
    await settle(runner.run(makeFakeTx({ maxTime: 1_500 }), () => 1n));
    expect(runner.getSnapshot()).toMatchObject({ name: "failed", error: { code: "TRY_AGAIN_LATER_EXHAUSTED" } });
  });

  it("abort() stops resubmission, and the runner can run again", async () => {
    const { runner, sendTransaction } = setup(vi.fn().mockResolvedValue(success), ["TRY_AGAIN_LATER"]);
    const first = runner.run(makeFakeTx({}), () => 1n).catch((e) => e);
    await vi.advanceTimersByTimeAsync(10);
    runner.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await first).toBeInstanceOf(Error);
    expect(sendTransaction).toHaveBeenCalledTimes(1);

    sendTransaction.mockResolvedValue({ status: "PENDING" });
    expect(await settle(runner.run(makeFakeTx({}), () => 2n))).toMatchObject({ value: 2n });
  });

  it("applies the same resubmission to pre-signed (multisig) envelopes", async () => {
    const { runner, sendTransaction } = setup(vi.fn().mockResolvedValue(success), ["TRY_AGAIN_LATER", "DUPLICATE"]);
    const signed = (makeFakeTx({}) as unknown as { signed: Parameters<typeof runner.submitSigned>[0] }).signed;
    await settle(runner.submitSigned(signed));
    expect(sendTransaction.mock.calls.map(([tx]) => tx)).toEqual([signed, signed]);
    expect(runner.getSnapshot().name).toBe("confirmed");
  });

  it.each([
    ["every read throws", vi.fn().mockRejectedValue(new Error("Failed to fetch"))],
    ["a read hangs", vi.fn(() => new Promise(() => {}))],
    ["NOT_FOUND carries no close time", vi.fn().mockResolvedValue(notFound(10))],
  ])("terminates at the wall-clock cap when %s", async (_name, getTransaction) => {
    const { runner } = setup(getTransaction);
    await settle(runner.run(makeFakeTx({}), () => 1n));
    expect(runner.getSnapshot()).toMatchObject({ name: "failed", error: { code: "CONFIRMATION_UNKNOWN" } });
  });

  it("fails over to a healthy endpoint after three errors", async () => {
    const healthy = { getTransaction: vi.fn().mockResolvedValue(success) };
    vi.mocked(rpcPool).mockReturnValue({
      pinnedUrl: () => "https://pinned.test",
      stats: () => [
        { url: "https://pinned.test", state: "healthy" },
        { url: "https://backup.test", state: "healthy" },
      ],
    } as unknown as ReturnType<typeof rpcPool>);
    vi.mocked(rpcServer).mockReturnValue(healthy as unknown as rpc.Server);
    const { runner, getTransaction, sendTransaction } = setup(vi.fn().mockRejectedValue(new Error("HTTP 503")));
    expect(await settle(runner.run(makeFakeTx({}), () => 9n))).toMatchObject({ value: 9n });
    expect(getTransaction).toHaveBeenCalledTimes(3);
    expect(rpcServer).toHaveBeenCalledWith("https://backup.test");
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("ends at once on a wrong-network error", async () => {
    const { runner, getTransaction } = setup(vi.fn().mockRejectedValue(new Error("RPC network mismatch: changed")));
    await settle(runner.run(makeFakeTx({}), () => 1n));
    expect(getTransaction).toHaveBeenCalledTimes(1);
    expect(runner.getSnapshot()).toMatchObject({ name: "failed", error: { kind: "wrong-network" } });
  });

  it("ignores expiry evidence from a lagging node", async () => {
    const getTransaction = vi.fn()
      .mockResolvedValueOnce(notFound(50, 1_000))
      .mockResolvedValueOnce(notFound(40, 2_000))
      .mockResolvedValue(success);
    const { runner } = setup(getTransaction);
    expect(await settle(runner.run(makeFakeTx({ maxTime: 1_500 }), () => 3n))).toMatchObject({ value: 3n });
  });

  it("marks an undecodable return value as confirmed-undecoded", async () => {
    const { runner } = setup(vi.fn().mockResolvedValue(success));
    const error = await settle(runner.run(makeFakeTx({}), () => {
      throw new Error("bad value");
    }));
    expect(error).toMatchObject({ described: { kind: "unknown", code: "RETURN_UNDECODED" } });
    expect(runner.getSnapshot()).toMatchObject({ name: "confirmed-undecoded", ledger: 11 });
  });

  it("hands a pending run to the tracker and stops polling", async () => {
    const { runner, getTransaction } = setup(vi.fn().mockResolvedValue(notFound(10, 1)));
    const run = runner.run(makeFakeTx({}), () => 1n);
    await vi.advanceTimersByTimeAsync(1_000);
    runner.handoff(async () => ({ state: "confirmed", ledger: 77 }) as never);
    expect(await settle(run)).toMatchObject({ value: undefined, ledger: 77 });
    expect(getTransaction).toHaveBeenCalledTimes(1);
  });

  it("rejects a handoff before submission without sending", async () => {
    const { runner, sendTransaction } = setup(vi.fn());
    const run = runner.run(makeFakeTx({}), () => 1n);
    runner.handoff(vi.fn());
    expect(await settle(run)).toMatchObject({ described: { code: "MONITORING_DETACHED" } });
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("forwards simulation events so a token failure is attributed to USDC", async () => {
    const fixture = failedSlippage();
    const event = fixture.resultMetaXdr.v3().sorobanMeta()!.diagnosticEvents()[0];
    event.event().contractId(StrKey.decodeContract(CONTRACTS.usdc) as never);
    event.event().body().v0().data(xdr.ScVal.scvError(xdr.ScError.sceContract(10)));
    const runner = new TxLifecycle<bigint>({ server: {} as rpc.Server, contract: "usdc" });
    const tx = {
      get result(): never {
        throw new Error("simulation failed");
      },
      simulation: { error: "HostError", events: [event] },
    } as unknown as AssembledTransaction<bigint>;
    await expect(runner.run(tx, () => 1n)).rejects.toThrow();
    expect(runner.getSnapshot()).toMatchObject({ name: "failed", error: { contract: "usdc", code: "USDCInsufficientBalance" } });
  });

  it("checkTransaction reports the inner code of a fee-bumped failure", async () => {
    const inner = new xdr.InnerTransactionResult({
      feeCharged: xdr.Int64.fromString("100"),
      result: xdr.InnerTransactionResultResult.txFailed([]),
      ext: new xdr.InnerTransactionResultExt(0),
    });
    const resultXdr = new xdr.TransactionResult({
      feeCharged: xdr.Int64.fromString("200"),
      result: xdr.TransactionResultResult.txFeeBumpInnerFailed(
        new xdr.InnerTransactionResultPair({ transactionHash: Buffer.alloc(32), result: inner }),
      ),
      ext: new xdr.TransactionResultExt(0),
    });
    vi.mocked(rpcServer).mockReturnValue({
      getTransaction: async () => ({ status: "FAILED", resultXdr }),
    } as unknown as rpc.Server);
    expect(await checkTransaction("00")).toEqual({ kind: "failed", resultCode: "txFailed" });
  });
});
