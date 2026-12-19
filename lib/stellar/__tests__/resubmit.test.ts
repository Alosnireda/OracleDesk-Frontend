import { afterEach, describe, expect, it, vi } from "vitest";
import { Account, Keypair, Networks, Operation, TransactionBuilder, type FeeBumpTransaction, type rpc, type Transaction } from "@stellar/stellar-sdk";
import { RESUBMIT_MAX_MS, sendWithRetry } from "../resubmit";
import { evaluateTxStatus, type TrackedTx } from "../tx-tracker-core";

function build(timeout = 60): Transaction {
  return new TransactionBuilder(new Account(Keypair.random().publicKey(), "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.bumpSequence({ bumpTo: "2" }))
    .setTimeout(timeout)
    .build();
}

function server(...statuses: string[]) {
  const sendTransaction = vi.fn();
  for (const status of statuses) sendTransaction.mockResolvedValueOnce({ status });
  sendTransaction.mockResolvedValue({ status: statuses.at(-1) });
  return { sendTransaction };
}

const instant = async () => {};
const early = async () => 0;

describe("sendWithRetry", () => {
  afterEach(() => vi.useRealTimers());

  it.each([["PENDING"], ["ERROR"]])("returns %s after one send", async (status) => {
    const rpc = server(status);
    expect((await sendWithRetry(rpc, build())).status).toBe(status);
    expect(rpc.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it.each([["PENDING"], ["DUPLICATE"]])("resends the same object until %s", async (status) => {
    const rpc = server("TRY_AGAIN_LATER", "TRY_AGAIN_LATER", status);
    const tx = build();
    const onRetry = vi.fn();
    expect((await sendWithRetry(rpc, tx, { onRetry, sleep: instant, ledgerNow: early })).status).toBe(status);
    expect(rpc.sendTransaction.mock.calls.every(([sent]) => sent === tx)).toBe(true);
    expect(onRetry.mock.calls.map(([attempt]) => attempt)).toEqual([1, 2]);
  });

  it.each([
    ["ledger time nears maxTime", (tx: Transaction) => async () => Number(tx.timeBounds!.maxTime) - 5],
    ["the ledger clock is unreadable", () => async () => Promise.reject(new Error("down"))],
  ])("stops when %s", async (_name, clock) => {
    const rpc = server("TRY_AGAIN_LATER");
    const tx = build();
    expect((await sendWithRetry(rpc, tx, { sleep: instant, ledgerNow: clock(tx) })).status).toBe("TRY_AGAIN_LATER");
    expect(rpc.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("uses the inner maxTime of a fee bump", async () => {
    const inner = build();
    inner.sign(Keypair.random());
    const bump: FeeBumpTransaction = TransactionBuilder.buildFeeBumpTransaction(Keypair.random(), "200", inner, Networks.TESTNET);
    const rpc = server("TRY_AGAIN_LATER");
    await sendWithRetry(rpc, bump, { sleep: instant, ledgerNow: async () => Number(inner.timeBounds!.maxTime) });
    expect(rpc.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("caps envelopes without maxTime at RESUBMIT_MAX_MS", async () => {
    vi.useFakeTimers();
    const rpc = server("TRY_AGAIN_LATER");
    const started = Date.now();
    const sent = sendWithRetry(rpc, build(0));
    await vi.advanceTimersByTimeAsync(RESUBMIT_MAX_MS);
    expect((await sent).status).toBe("TRY_AGAIN_LATER");
    expect(Date.now() - started).toBeLessThanOrEqual(RESUBMIT_MAX_MS);
  });

  it("stops between attempts when aborted", async () => {
    const rpc = server("TRY_AGAIN_LATER");
    const controller = new AbortController();
    await sendWithRetry(rpc, build(), { signal: controller.signal, ledgerNow: early, sleep: async () => controller.abort() });
    expect(rpc.sendTransaction).toHaveBeenCalledTimes(1);
  });
});

describe("tracker during resubmission", () => {
  it("keeps the record pending while the hash is still unknown to RPC", () => {
    const record: TrackedTx = {
      hash: "a".repeat(64),
      kind: "buy",
      holder: "G".padEnd(56, "A"),
      amounts: {},
      networkPassphrase: Networks.TESTNET,
      submittedAt: Date.now(),
      state: "pending",
    };
    const res = { status: "NOT_FOUND", latestLedger: 1, latestLedgerCloseTime: 1 } as unknown as rpc.Api.GetTransactionResponse;
    expect(evaluateTxStatus(record, res).state).toBe("pending");
  });
});
