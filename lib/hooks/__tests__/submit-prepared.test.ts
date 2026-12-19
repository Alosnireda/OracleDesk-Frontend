import { describe, expect, it, vi } from "vitest";
import { submitPrepared, type PreparedWrite } from "@/lib/hooks/useStellar";
import { submit } from "@/lib/stellar/typed-call";

vi.mock("@/lib/stellar/typed-call", async (original) => ({
  ...(await original<typeof import("@/lib/stellar/typed-call")>()),
  submit: vi.fn(async () => ({ value: null, txHash: null, ledger: null })),
}));

describe("submitPrepared", () => {
  it("keeps the token role for a USDC transfer", async () => {
    const tx = {} as PreparedWrite["tx"];
    await submitPrepared({ tx, contract: "usdc", kind: "usdc-transfer" } as PreparedWrite);
    expect(submit).toHaveBeenCalledWith(tx, "usdc");
  });
});
