import React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Account, Address, Operation, TransactionBuilder, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { CONTRACTS, NETWORK_PASSPHRASE } from "@/lib/stellar/config";
import { Client } from "@/lib/stellar/generated/market-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeLpMarket, creator } from "@/lib/stellar/__tests__/fixtures/lp-market";
import { useClaimPoolRemainder } from "../useStellar";

const mocks = vi.hoisted(() => ({ getMarket: vi.fn(), claim: vi.fn(), sign: vi.fn(), send: vi.fn(), getTransaction: vi.fn(), track: vi.fn() }));
const network = () => ({ isWrongNetwork: false, walletNetwork: { state: "match" }, rpcNetwork: { status: "ok" }, networkEpoch: 0, assertNetworkCurrent: vi.fn() });
vi.mock("@/lib/contexts/WalletContext", () => ({
  useWalletAddress: () => ({ address: creator }),
  useWalletNetwork: () => network(),
}));
vi.mock("@/lib/stellar/WalletProvider", () => ({
  useWalletSigner: () => ({ publicKey: creator, signTransaction: vi.fn() }),
  useWalletNetwork: () => network(),
}));
vi.mock("@/lib/hooks/useViewedAddress", () => ({ useViewedAddress: () => ({ isWatching: false }) }));
vi.mock("@/lib/stellar/tx-tracker", () => ({ useTxTracker: () => ({ track: mocks.track }) }));
vi.mock("@/lib/stellar/integrity-monitor", () => ({
  useIntegrityMonitor: () => ({ status: "ok", results: null }),
  integrityMonitor: { snapshot: () => ({ status: "ok", results: null }), ensureFresh: async () => ({ status: "ok" }) },
}));
const fixture = vi.hoisted(() => ({ spec: undefined as Client["spec"] | undefined }));
vi.mock("@/lib/stellar/clients", () => ({
  marketCore: () => ({ get spec() { return fixture.spec; }, get_market: mocks.getMarket, claim_pool_remainder: mocks.claim }),
  rpcServer: () => ({ sendTransaction: mocks.send, getTransaction: mocks.getTransaction }),
  currentRpcUrl: () => "http://localhost", rpcPool: () => null, withPinnedRpc: (run: (url: string) => unknown) => run("http://localhost"),
  token: {}, Outcomes: {}, reasoningRegistry: vi.fn(),
}));
vi.mock("@/lib/stellar/market-batch", () => ({ createMarketBatcher: () => ({}) }));
vi.mock("@/lib/stellar/submit-queue", async (original) => ({ ...await original<typeof import("@/lib/stellar/submit-queue")>(), getSubmitQueue: () => ({ enqueue: (job: { run: (context: { attempt: number; signal: AbortSignal }) => unknown }) => job.run({ attempt: 0, signal: new AbortController().signal }) }) }));
vi.mock("@/lib/pwa/update-context", () => ({ useUpdatePending: () => false }));

describe("fresh creator-claim guard", () => {
  let client: QueryClient;
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  beforeEach(() => {
    vi.clearAllMocks(); client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    fixture.spec = new Client({ contractId: CONTRACTS.marketCore, networkPassphrase: NETWORK_PASSPHRASE, rpcUrl: "https://example.com" }).spec;
    client.setQueryData(["stellar", "collateral", NETWORK_PASSPHRASE, CONTRACTS.marketCore], { decimals: 7, symbol: "USDC" });
    mocks.getMarket.mockResolvedValue({ result: makeLpMarket({ status: { tag: "Void", values: undefined } }), simulation: { latestLedger: 100 } });
  });
  it.each([
    ["AlreadyClaimed", makeLpMarket({ lp_claimed: true, reserve_yes: 0n, reserve_no: 0n, status: { tag: "Void", values: undefined } })],
    ["NotFinal", makeLpMarket()],
  ])("refuses %s before building or signing", async (code, market) => {
    mocks.getMarket.mockResolvedValue({ result: market, simulation: { latestLedger: 100 } });
    const hook = renderHook(() => useClaimPoolRemainder(), { wrapper });
    await act(async () => { await expect(hook.result.current.mutateAsync({ marketId: "7" })).rejects.toMatchObject({ described: { code } }); });
    expect(mocks.claim).not.toHaveBeenCalled(); expect(mocks.sign).not.toHaveBeenCalled();
  });
  it("refuses another creator before signing", async () => {
    mocks.getMarket.mockResolvedValue({ result: makeLpMarket({ creator: "GOTHER" }), simulation: { latestLedger: 100 } });
    const hook = renderHook(() => useClaimPoolRemainder(), { wrapper });
    await act(async () => { await expect(hook.result.current.mutateAsync({ marketId: "7" })).rejects.toThrow(/Only this market's creator/); });
    expect(mocks.claim).not.toHaveBeenCalled();
  });
  it("reviews an authorized pool claim before signing and tracks its submitted hash", async () => {
    const market = makeLpMarket({ status: { tag: "Void", values: undefined } });
    const marketKey = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Market"), nativeToScVal(7n, { type: "u64" })]);
    const contract = Address.fromString(CONTRACTS.marketCore).toScAddress();
    const durable = xdr.ContractDataDurability.persistent();
    const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract, durability: durable, key: marketKey,
    }));
    const ledgerEntry = (value: typeof market) => new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 100,
      data: xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
        ext: new xdr.ExtensionPoint(0), contract, durability: durable, key: marketKey,
        val: fixture.spec!.nativeToScVal(value, xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name: "Market" }))),
      })),
      ext: new xdr.LedgerEntryExt(0),
    });
    const arg = nativeToScVal(7n, { type: "u64" });
    const invocation = new xdr.InvokeContractArgs({ contractAddress: contract, functionName: "claim_pool_remainder", args: [arg] });
    const built = new TransactionBuilder(new Account(creator, "0"), { fee: "100", networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation(Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(invocation),
        auth: [new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation: new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invocation),
            subInvocations: [],
          }),
        })],
      }))
      .setTimeout(30).build();
    vi.spyOn(built, "hash").mockReturnValue(Buffer.from("a".repeat(64), "hex"));
    const tx = {
      built, result: 0n, sign: mocks.sign, signed: built,
      simulation: { stateChanges: [{
        key, type: 1, before: ledgerEntry(market),
        after: ledgerEntry({ ...market, lp_claimed: true }),
      }] },
    };
    mocks.claim.mockResolvedValue(tx);
    mocks.sign.mockResolvedValue(undefined);
    mocks.send.mockResolvedValue({ status: "PENDING" });
    mocks.getTransaction.mockResolvedValue({ status: "SUCCESS", ledger: 101, returnValue: nativeToScVal(0n, { type: "i128" }) });

    const { result } = renderHook(() => useClaimPoolRemainder(), { wrapper });
    const reject = vi.fn(async () => false);
    await act(async () => {
      await expect(result.current.mutateAsync({ marketId: "7", review: reject })).rejects.toThrow("cancelled");
    });
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.track).not.toHaveBeenCalled();

    const approve = vi.fn(async () => true);
    await act(async () => {
      await expect(result.current.mutateAsync({ marketId: "7", review: approve })).resolves.toMatchObject({ payout: 0n });
    });
    expect(approve).toHaveBeenCalledOnce();
    expect(mocks.sign).toHaveBeenCalledOnce();
    expect(mocks.track).toHaveBeenCalledWith(expect.objectContaining({ kind: "pool-claim", holder: creator, marketId: "7" }));
    expect(mocks.send).toHaveBeenCalledOnce();
  });
});
