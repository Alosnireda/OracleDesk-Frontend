import type { PreparedWrite } from "@/lib/hooks/useStellar";
import type { ReviewModel } from "@/lib/stellar/tx-decode";
import type { Effect } from "@/lib/stellar/state-changes";

export type ReviewReason =
  | "transfer" | "identity-override" | "unknown-write" | "third-party-effect"
  | "rebuilt" | "first-after-switch" | "multisig";

export interface ReviewPolicyInput {
  kind: PreparedWrite["kind"];
  signer: string;
  model: ReviewModel;
  effects?: Effect[];
  changedFrom?: ReviewModel;
  overriddenIdentities: boolean;
  firstAfterSwitch: boolean;
  multisig: boolean;
}

export function mustReview(i: ReviewPolicyInput): { force: boolean; reasons: ReviewReason[] } {
  const reasons: ReviewReason[] = [];
  if (i.kind === "usdc-transfer") reasons.push("transfer");
  if (i.overriddenIdentities) reasons.push("identity-override");
  if (i.effects?.some((e) => e.kind === "unknown")) reasons.push("unknown-write");
  if (i.effects?.some((e) =>
    (e.kind === "usdc-balance" || e.kind === "position") && e.holder !== i.signer
  )) reasons.push("third-party-effect");
  if (i.changedFrom) reasons.push("rebuilt");
  if (i.firstAfterSwitch) reasons.push("first-after-switch");
  if (i.multisig) reasons.push("multisig");
  return { force: reasons.length > 0, reasons };
}
