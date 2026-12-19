"use client";

import { useCallback, useEffect, useRef } from "react";
import { NETWORK_PASSPHRASE, IDENTITIES } from "@/lib/stellar/config";
import { useWalletAddress, useWalletNetwork } from "@/lib/contexts/WalletContext";
import type { PreparedWrite, PreparedWriteReview } from "./useStellar";
import type { ReviewReason } from "@/lib/stellar/review-policy";
import { mustReview } from "@/lib/stellar/review-policy";
import type { ReviewModel } from "@/lib/stellar/tx-decode";
import type { Effect } from "@/lib/stellar/state-changes";
import { clearLegacySkip, readSkippable, type SkippableKind } from "@/lib/settings/review-preference";

const switches = new Set<string>();

export function identitiesTouchedOverridden(model: ReviewModel): boolean {
  const touches = new Set([model.contractId, model.source, ...model.args.map((a) => a.raw)]);
  return [...touches].some((value) =>
    Object.values(IDENTITIES).some((entry) => typeof value === "string" && value.includes(entry.address) && entry.matchesManifest === false)
  );
}

export function useReviewGate(
  kind: PreparedWrite["kind"],
  open: (model: ReviewModel, changedFrom?: ReviewModel, reasons?: ReviewReason[]) => Promise<boolean>,
): PreparedWriteReview {
  const { address } = useWalletAddress();
  const { networkEpoch } = useWalletNetwork();

  useEffect(() => { clearLegacySkip(); }, []);

  return useCallback(async (prepared, model, changedFrom, forceReview = false, effects: Effect[] = []) => {
    const signer = address ?? model.source;
    const scope = `${networkEpoch}:${NETWORK_PASSPHRASE}:${signer}`;
    const firstAfterSwitch = !switches.has(scope);
    if (firstAfterSwitch) switches.add(scope);

    const policy = mustReview({
      kind,
      signer,
      model,
      effects,
      changedFrom,
      overriddenIdentities: identitiesTouchedOverridden(model),
      firstAfterSwitch,
      multisig: false,
    });

    const skippable = kind === "buy" || kind === "sell" || kind === "redeem";
    if (!forceReview && !policy.force && skippable) {
      const preference = readSkippable(signer, NETWORK_PASSPHRASE);
      if (preference.has(kind as SkippableKind)) return true;
    }

    return open(model, changedFrom, policy.reasons);
  }, [address, kind, networkEpoch, open]);
}
