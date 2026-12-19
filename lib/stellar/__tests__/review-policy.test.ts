import { describe, expect, it } from "vitest";
import { mustReview } from "../review-policy";

const model = { contractId: "C1", source: "G1", fn: "buy", args: [], network: "Test SDF Network", sequence: "1", fee: "100", validFrom: null, validUntil: null, hash: "h" } as any;

describe("mustReview", () => {
  it("forces transfer and warning reasons", () => {
    expect(mustReview({ kind: "usdc-transfer", signer: "G1", model, overriddenIdentities: false, firstAfterSwitch: false, multisig: false }).reasons).toContain("transfer");
    expect(mustReview({ kind: "buy", signer: "G1", model, effects: [{ kind: "unknown" }] as any, overriddenIdentities: false, firstAfterSwitch: false, multisig: false }).reasons).toContain("unknown-write");
  });
  it("keeps normal trades skippable", () => {
    expect(mustReview({ kind: "buy", signer: "G1", model, effects: [{ kind: "position", holder: "G1" }, { kind: "usdc-balance", holder: "G1" }] as any, overriddenIdentities: false, firstAfterSwitch: false, multisig: false }).force).toBe(false);
  });
});
