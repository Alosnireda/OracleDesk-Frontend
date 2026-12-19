import { act, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AssembledTransaction } from "@stellar/stellar-sdk/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTxRunner } from "@/lib/hooks/useStellar";
import { NETWORK_PASSPHRASE } from "@/lib/stellar/config";
import { TransactionTrackerProvider, useTxTracker } from "@/lib/stellar/tx-tracker";
import { TX_POLL_INTERVAL_MS } from "@/lib/stellar/tx-tracker-core";

const mocks = vi.hoisted(() => ({
  holder: "G".padEnd(56, "A"),
  server: { sendTransaction: vi.fn(), getTransaction: vi.fn() },
}));

vi.mock("@/lib/stellar/WalletProvider", async (original) => ({
  ...(await original<typeof import("@/lib/stellar/WalletProvider")>()),
  useWalletAddress: () => ({ address: mocks.holder }),
  useWalletNetwork: () => ({ networkEpoch: 0 }),
}));
vi.mock("@/lib/stellar/clients", async (original) => ({
  ...(await original<typeof import("@/lib/stellar/clients")>()),
  rpcServer: () => mocks.server,
  rpcPool: () => null,
}));
vi.mock("@/components/ui/tx-toast", () => ({ TxToastContainer: () => null }));

describe("unmounting mid-poll", () => {
  afterEach(() => vi.useRealTimers());

  it("leaves the tracker as the only poller and settles the run from it", async () => {
    vi.useFakeTimers();
    mocks.server.sendTransaction.mockResolvedValue({ status: "PENDING" });
    mocks.server.getTransaction.mockResolvedValue({ status: "NOT_FOUND", latestLedger: 1 });
    const hash = "b".repeat(64);
    let outcome: Promise<unknown> = Promise.resolve();

    function Writer() {
      const runner = useTxRunner("marketCore");
      const tracker = useTxTracker();
      const start = () => {
        const tx = { result: 1n, simulation: {}, sign: async () => {}, signed: { hash: () => Buffer.from(hash, "hex") } };
        outcome = runner.start(tx as unknown as AssembledTransaction<bigint>, () => 1n, (h) =>
          tracker.track({ hash: h, kind: "buy", holder: mocks.holder, amounts: {}, networkPassphrase: NETWORK_PASSPHRASE }),
        );
      };
      return <button onClick={start}>go</button>;
    }

    const client = new QueryClient();
    const tree = (mounted: boolean) => (
      <QueryClientProvider client={client}>
        <TransactionTrackerProvider>{mounted ? <Writer /> : null}</TransactionTrackerProvider>
      </QueryClientProvider>
    );
    const view = render(tree(true));
    await act(async () => {
      view.getByText("go").click();
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await act(async () => view.rerender(tree(false)));

    mocks.server.getTransaction.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(TX_POLL_INTERVAL_MS * 4));
    expect(mocks.server.getTransaction).toHaveBeenCalledTimes(4);

    mocks.server.getTransaction.mockResolvedValue({ status: "SUCCESS", ledger: 9 });
    await act(async () => vi.advanceTimersByTimeAsync(TX_POLL_INTERVAL_MS));
    await expect(outcome).resolves.toMatchObject({ value: undefined, txHash: hash, ledger: 9 });
  });
});
