import React from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTRACTS, NETWORK_PASSPHRASE } from "@/lib/stellar/config";
import { creator, makeLpMarket } from "@/lib/stellar/__tests__/fixtures/lp-market";
import { TransactionTrackerProvider, useTxTracker } from "@/lib/stellar/tx-tracker";
import { loadRecords } from "@/lib/stellar/tx-tracker-core";
import { invalidateSigningEpoch } from "@/lib/stellar/rpc-network-guard";
import { useBuy, useSell } from "../useStellar";

const mocks = vi.hoisted(() => ({
  sign: vi.fn(), send: vi.fn(), getTransaction: vi.fn(), track: vi.fn(), confirm: vi.fn(), cancel: vi.fn(),
  v2: true, builds: 0, queue: undefined as unknown,
}));
const network = () => ({ isWrongNetwork: false, walletNetwork: { state: "match" }, rpcNetwork: { status: "ok" }, networkEpoch: 0, assertNetworkCurrent: vi.fn() });

/** Same shape as the fake in tx-lifecycle.test.ts; each build gets its own envelope hash. */
function fakeTx(fn: string) {
  const hash = Buffer.alloc(32, ++mocks.builds);
  return {
    fn,
    result: 50n,
    sign: () => mocks.sign(),
    signed: { hash: () => hash, timeBounds: undefined },
    built: { timeBounds: undefined },
    simulation: { stateChanges: [{ key: { switch: () => ({ name: "contractData" }) } }] },
  };
}
function view(result: unknown) {
  return async () => ({ result, simulation: {} });
}

vi.mock("@/lib/contexts/WalletContext", () => ({ useWalletAddress: () => ({ address: creator }), useWalletNetwork: () => network() }));
vi.mock("@/lib/stellar/WalletProvider", () => ({
  useWalletSigner: () => ({ publicKey: creator, signTransaction: vi.fn() }),
  useWalletNetwork: () => network(),
}));
vi.mock("@/lib/hooks/useViewedAddress", () => ({ useViewedAddress: () => ({ isWatching: false }) }));
// A fresh queue per test: the singleton's dedupe window would otherwise join identical trades across tests.
vi.mock("@/lib/stellar/submit-queue", async (original) => ({
  ...await original<typeof import("@/lib/stellar/submit-queue")>(),
  getSubmitQueue: () => mocks.queue,
}));
vi.mock("@/lib/pwa/update-context", () => ({ useUpdatePending: () => false }));
vi.mock("@/components/ui/tx-toast", () => ({ TxToastContainer: () => null }));
vi.mock("@/lib/stellar/integrity-monitor", () => {
  const snapshot = { status: "ok", results: null, verifiedAtLedger: 0, executables: { marketCore: "" } };
  return { integrityMonitor: { snapshot: () => snapshot, ensureFresh: async () => snapshot }, onMarketCoreUpgrade: () => () => {}, INTEGRITY_MAX_AGE_LEDGERS: 5 };
});
vi.mock("@/lib/stellar/clients", () => ({
  marketCore: () => ({
    spec: {},
    get_config: view({ paused: false }),
    quote_buy: view(100n),
    buy: async () => fakeTx("buy"),
    buy_v2: async () => fakeTx("buy_v2"),
    sell: async () => fakeTx("sell"),
    sell_v2: async () => fakeTx("sell_v2"),
  }),
  rpcServer: () => ({ sendTransaction: mocks.send, getTransaction: mocks.getTransaction, getLatestLedger: async () => ({ sequence: 1, closeTime: "100" }) }),
  withPinnedRpc: (run: () => unknown) => run(),
  currentRpcUrl: () => "http://localhost", rpcPool: () => null, token: {}, Outcomes: { Yes: {}, No: {} }, reasoningRegistry: vi.fn(), resolver: vi.fn(),
}));
vi.mock("@/lib/stellar/market-batch", () => ({ createMarketBatcher: () => ({ load: async () => ({ view: { market: { close_time: 10_000n } } }) }) }));
vi.mock("@/lib/stellar/ledger-entries", () => ({
  rpcServer: vi.fn(), marketLedgerKey: vi.fn(), positionLedgerKey: vi.fn(),
  readTradeSnapshot: async () => ({
    ledger: 1, marketLiveUntil: null, positionLiveUntil: null,
    market: makeLpMarket({ close_time: 10_000n, reserve_yes: 10_000_000_000n, reserve_no: 10_000_000_000n }),
    position: { yes: 1_000_000_000n, no: 0n },
  }),
}));
vi.mock("@/lib/stellar/ledger-clock", () => ({ fetchLatestLedger: async () => ({ closeTime: 100 }), ledgerClock: { getLatest: () => undefined } }));
vi.mock("@/lib/stellar/trade-v2", async (original) => ({
  ...await original<typeof import("@/lib/stellar/trade-v2")>(),
  detectMarketCoreTradeV2: async () => ({ state: mocks.v2 ? "v2" : "legacy", wasmHash: null }),
}));
vi.mock("@/lib/stellar/trustline", async (original) => ({
  ...await original<typeof import("@/lib/stellar/trustline")>(),
  usdcClassicAsset: async () => ({}),
  getTrustlineState: async () => ({ kind: "present", authorized: true }),
}));
vi.mock("@/lib/stellar/tx-decode", () => ({
  describeAssembled: (tx: { fn: string }) => ({ contractId: CONTRACTS.marketCore, fn: tx.fn, source: creator }),
  assertIntentMatches: vi.fn(),
}));
vi.mock("@/lib/stellar/state-changes", () => ({ decodeStateChanges: () => [], assertEffectsMatchIntent: vi.fn(), effectsMismatch: (m: string) => new Error(m), resolveSimulatedEffect: vi.fn() }));
vi.mock("@/lib/stellar/optimistic-cache", () => ({ confirmTrade: mocks.confirm, cancelTradeReads: mocks.cancel }));
vi.mock("@/lib/observability/analytics", async (original) => ({
  ...await original<typeof import("@/lib/observability/analytics")>(),
  track: mocks.track,
}));

const badSequence = () => new xdr.TransactionResult({
  feeCharged: xdr.Int64.fromString("100"),
  result: xdr.TransactionResultResult.txBadSeq(),
  ext: new xdr.TransactionResultExt(0),
});

let client: QueryClient;
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={client}><TransactionTrackerProvider>{children}</TransactionTrackerProvider></QueryClientProvider>
);
const render = () => renderHook(() => ({ buy: useBuy(), sell: useSell(), tracker: useTxTracker() }), { wrapper });

const sellParams = { marketId: "7", outcome: "Yes" as const, shares: 50_000_000n, slippageBps: 100 };
const buyParams = { marketId: "7", outcome: "Yes" as const, collateralIn: 10_000_000n, slippageBps: 100 };
const success = { status: "SUCCESS", ledger: 9, returnValue: nativeToScVal(50n, { type: "i128" }) };

/** Holds the wallet prompt open until released. */
function holdSignature() {
  let release!: () => void;
  mocks.sign.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
  return () => release();
}

beforeEach(async () => {
  vi.resetAllMocks();
  const { SubmitQueue } = await vi.importActual<typeof import("@/lib/stellar/submit-queue")>("@/lib/stellar/submit-queue");
  mocks.queue = new SubmitQueue();
  window.localStorage.clear();
  mocks.v2 = true;
  mocks.cancel.mockResolvedValue({ holder: creator });
  mocks.sign.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue({ status: "PENDING" });
  mocks.getTransaction.mockResolvedValue(success);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  client.setQueryData(["stellar", "collateral", NETWORK_PASSPHRASE, CONTRACTS.marketCore], { decimals: 7, symbol: "USDC" });
});
afterEach(cleanup);

describe("sell lifecycle parity", () => {
  it("confirms a sell, tracks it durably and credits the planned collateral", async () => {
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    mocks.sign.mockImplementationOnce(async () => { clock += 6_000; });
    const { result } = render();
    let data!: Awaited<ReturnType<typeof result.current.sell.mutateAsync>>;
    await act(async () => { data = await result.current.sell.mutateAsync(sellParams); });
    now.mockRestore();

    expect(result.current.sell.phase.name).toBe("confirmed");
    const [record] = loadRecords(window.localStorage, NETWORK_PASSPHRASE, Date.now(), creator);
    expect(record).toMatchObject({ kind: "sell", hash: data.txHash, amounts: { maxSharesIn: String(data.maxSharesIn), collateralOut: String(data.collateralOut) } });
    expect(mocks.confirm.mock.calls[0][1]).toMatchObject({ kind: "sell", sharesSold: 50n, collateralOut: data.collateralOut });
    expect(mocks.track).toHaveBeenCalledWith("trade_submitted", expect.objectContaining({ action: "sell" }));
    expect(mocks.track).toHaveBeenCalledWith("trade_wallet_prompted", { action: "sell" });
    expect(mocks.track).toHaveBeenCalledWith("trade_completed", expect.objectContaining({ action: "sell", durationBucket: "5-15s" }));
  });

  it.each([[true], [false]])("shows the signing deadline only for v2 (v2=%s)", async (v2) => {
    mocks.v2 = v2;
    const release = holdSignature();
    const { result } = render();
    let done!: Promise<unknown>;
    act(() => { done = result.current.sell.mutateAsync(sellParams); });
    await waitFor(() => expect(result.current.sell.phase.name).toBe("awaiting-signature"));
    const phase = result.current.sell.phase;
    expect(phase.name === "awaiting-signature" && Boolean(phase.deadline)).toBe(v2);
    await act(async () => { release(); await done; });
  });

  it("never submits a superseded signature", async () => {
    const release = holdSignature();
    const { result } = render();
    let done!: Promise<unknown>;
    act(() => { done = result.current.sell.mutateAsync(sellParams); done.catch(() => {}); });
    await waitFor(() => expect(result.current.sell.phase.name).toBe("awaiting-signature"));
    await act(async () => {
      result.current.sell.cancelSigning();
      release();
      await expect(done).rejects.toThrow(/replaced by a newer request/);
    });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("does not submit when the RPC network changes during signing", async () => {
    mocks.sign.mockImplementationOnce(async () => invalidateSigningEpoch());
    const { result } = render();
    await act(async () => {
      await expect(result.current.sell.mutateAsync(sellParams)).rejects.toMatchObject({ described: { kind: "wrong-network" } });
    });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("reports an on-chain failure without retrying", async () => {
    mocks.getTransaction.mockResolvedValue({ status: "FAILED" });
    const { result } = render();
    const invalidated = vi.spyOn(client, "invalidateQueries");
    await act(async () => {
      await expect(result.current.sell.mutateAsync(sellParams)).rejects.toMatchObject({ described: { submission: "failed-on-chain" } });
    });
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(invalidated).toHaveBeenCalled();
  });

  it("keeps the tracker able to confirm a sell whose return value cannot be decoded", async () => {
    mocks.getTransaction.mockResolvedValue({ status: "SUCCESS", ledger: 9 });
    const { result } = render();
    await act(async () => {
      await expect(result.current.sell.mutateAsync(sellParams)).rejects.toThrow(/could not be decoded/);
    });
    await waitFor(() => expect(result.current.tracker.list[0]).toMatchObject({ kind: "sell", state: "confirmed" }));
  });

  it("tracks buys and sells the same way", async () => {
    const { result } = render();
    await act(async () => { await result.current.buy.mutateAsync(buyParams); });
    await act(async () => { await result.current.sell.mutateAsync(sellParams); });
    expect(result.current.buy.phase.name).toBe(result.current.sell.phase.name);
    const records = loadRecords(window.localStorage, NETWORK_PASSPHRASE, Date.now(), creator);
    expect(records.map((r) => r.kind).sort()).toEqual(["buy", "sell"]);
    expect(new Set(records.map((r) => Object.keys(r).sort().join())).size).toBe(1);
  });
});

describe("stale sequence retry", () => {
  beforeEach(() => mocks.send.mockResolvedValueOnce({ status: "ERROR", errorResult: badSequence() }));

  it("rebuilds and re-signs a different envelope, explaining the second prompt", async () => {
    mocks.sign.mockResolvedValueOnce(undefined);
    const { result } = render();
    let release!: () => void;
    mocks.sign.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
    let done!: Promise<unknown>;
    act(() => { done = result.current.buy.mutateAsync(buyParams); });
    await waitFor(() => expect(result.current.buy.phase).toMatchObject({ name: "awaiting-signature", retry: "stale-sequence" }));
    await act(async () => { release(); await done; });

    const [first, second] = mocks.send.mock.calls.map(([signed]) => signed.hash().toString("hex"));
    expect(second).not.toBe(first);
  });

  it("forces review on the retried attempt", async () => {
    const review = vi.fn(async () => true);
    const { result } = render();
    await act(async () => { await result.current.buy.mutateAsync({ ...buyParams, review }); });
    expect(review.mock.calls.map((call) => (call as unknown[])[3])).toEqual([false, true]);
  });
});
