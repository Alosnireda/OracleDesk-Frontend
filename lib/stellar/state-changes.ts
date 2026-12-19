import { Address, Asset, scValToNative, xdr, type rpc } from "@stellar/stellar-sdk";
import type { Spec } from "@stellar/stellar-sdk/contract";
import { CONTRACTS } from "./config";
import type { ContractKey } from "./contract-check";
import { UserFacingError } from "./errors";
import type { Market, Position } from "./generated/market-core";
import { classifyMarketCoreKey } from "./market-core-keys";
import type { ExpiryEffect } from "./resolution-deadline";
import { dataKeyName } from "./ledger-keys";
import { isMarket, isPosition, readUdt } from "./ledger-entries";
import { settlementOf } from "./lp";

type AuxEffect = {
  kind: "contract-aux";
  change: rpc.Api.LedgerEntryChange["type"];
  contract: ContractKey;
  variant: string;
  marketId: bigint | null;
  collateral?: string;
  before?: unknown;
  after?: unknown;
};

export type Effect =
  | AuxEffect
  | { kind: "usdc-balance"; holder: string; before: bigint; after: bigint; via: "trustline" | "sac-balance" }
  | { kind: "market"; marketId: bigint; before: Market | null; after: Market | null }
  | { kind: "position"; marketId: bigint; holder: string; before: Position; after: Position }
  | { kind: "treasury-entry"; name: string; before: unknown; after: unknown }
  | { kind: "unknown"; contractId: string | null; keyXdr: string; change: rpc.Api.LedgerEntryChange["type"] };

export interface EffectSummary {
  auxWrites: AuxEffect[];
  sourceUsdcDelta: bigint;
  sourceSharesDeltas: { marketId: bigint; yesDelta: bigint; noDelta: bigint }[];
  marketDeltas: { marketId: bigint; reserveYesDelta: bigint; reserveNoDelta: bigint }[];
  otherUsdcDeltas: { holder: string; delta: bigint }[];
  otherPositionChanges: { marketId: bigint; holder: string }[];
  unknownWrites: { contractId: string | null; keyXdr: string }[];
}

function parseBigIntAmount(val: unknown): bigint {
  if (typeof val === "bigint") return val;
  if (typeof val === "number") return BigInt(val);
  if (typeof val === "string") return BigInt(val);
  if (val && typeof val === "object" && "toBigInt" in val && typeof (val as { toBigInt(): bigint }).toBigInt === "function") {
    return (val as { toBigInt(): bigint }).toBigInt();
  }
  return 0n;
}

export function decodeStateChanges(
  changes: rpc.Api.LedgerEntryChange[],
  ctx: { specs?: Partial<Record<ContractKey, Spec>>; usdc?: Asset; networkPassphrase?: string },
): Effect[] {
  const effects: Effect[] = [];

  for (const ch of changes) {
    const key = ch.key;
    const keySwitch = key.switch().name;

    if (keySwitch === "ttl") {
      // TTL extensions are expected and benign
      continue;
    }

    if (keySwitch === "trustline") {
      const tl = key.trustLine();
      const asset = tl.asset();
      if (!ctx.usdc || ctx.usdc.isNative() || !asset.toXDR().equals(ctx.usdc.toTrustLineXDRObject().toXDR())) {
        effects.push({ kind: "unknown", contractId: null, keyXdr: key.toXDR("base64"), change: ch.type });
        continue;
      }
      const holder = Address.fromScAddress(
        xdr.ScAddress.scAddressTypeAccount(tl.accountId()),
      ).toString();

      const beforeEntry = ch.before?.data()?.trustLine?.();
      const afterEntry = ch.after?.data()?.trustLine?.();

      const beforeBal = beforeEntry ? parseBigIntAmount(beforeEntry.balance()) : 0n;
      const afterBal = afterEntry ? parseBigIntAmount(afterEntry.balance()) : 0n;

      effects.push({
        kind: "usdc-balance",
        holder,
        before: beforeBal,
        after: afterBal,
        via: "trustline",
      });
      continue;
    }

    if (keySwitch === "contractData") {
      const cd = key.contractData();
      const contractAddress = Address.fromScAddress(cd.contract()).toString();
      const keyVal = cd.key();

      // Check USDC contract SAC storage
      if (contractAddress === CONTRACTS.usdc) {
        // SAC Balance key: Vec[Symbol("Balance"), Address] or Symbol("Balance")
        const keyNative = scValToNative(keyVal);
        let holder: string | null = null;
        if (Array.isArray(keyNative) && keyNative[0] === "Balance" && typeof keyNative[1] === "string") {
          holder = keyNative[1];
        } else if (keyNative === "Balance") {
          // Sometimes tuple or map
          try {
            holder = Address.fromScVal(keyVal).toString();
          } catch {
            holder = null;
          }
        }

        if (holder) {
          const beforeVal = ch.before?.data()?.contractData?.()?.val();
          const afterVal = ch.after?.data()?.contractData?.()?.val();

          const beforeNative = beforeVal ? scValToNative(beforeVal) : null;
          const afterNative = afterVal ? scValToNative(afterVal) : null;

          const beforeAmount = parseBigIntAmount(
            beforeNative && typeof beforeNative === "object" && "amount" in beforeNative
              ? (beforeNative as { amount: unknown }).amount
              : beforeNative ?? 0n,
          );
          const afterAmount = parseBigIntAmount(
            afterNative && typeof afterNative === "object" && "amount" in afterNative
              ? (afterNative as { amount: unknown }).amount
              : afterNative ?? 0n,
          );

          effects.push({
            kind: "usdc-balance",
            holder,
            before: beforeAmount,
            after: afterAmount,
            via: "sac-balance",
          });
          continue;
        }
      }

      // Check MarketCore storage
      if (contractAddress === CONTRACTS.marketCore) {
        const candidate = classifyMarketCoreKey(keyVal);
        const classified = candidate && (
          candidate.spec.storage === "instance"
            ? candidate.variant === "Instance"
            : candidate.spec.storage === cd.durability().name
        ) ? candidate : null;
        if (classified?.variant === "Market" && classified.marketId !== undefined) {
          const { marketId } = classified;

          const beforeVal = ch.before?.data()?.contractData?.()?.val();
          const afterVal = ch.after?.data()?.contractData?.()?.val();

          const beforeMarket = beforeVal ? readUdt<Market>("Market", beforeVal) : null;
          const afterMarket = afterVal ? readUdt<Market>("Market", afterVal) : null;

          effects.push({
            kind: "market",
            marketId,
            before: isMarket(beforeMarket) ? beforeMarket : null,
            after: isMarket(afterMarket) ? afterMarket : null,
          });
          continue;
        }

        if (classified?.variant === "Position" && classified.marketId !== undefined && classified.holder) {
          const { marketId, holder } = classified;

          const beforeVal = ch.before?.data()?.contractData?.()?.val();
          const afterVal = ch.after?.data()?.contractData?.()?.val();

          const zeroPos: Position = { yes: 0n, no: 0n };
          const beforePos = beforeVal ? readUdt<Position>("Position", beforeVal) : zeroPos;
          const afterPos = afterVal ? readUdt<Position>("Position", afterVal) : zeroPos;

          if (!isPosition(beforePos) || !isPosition(afterPos)) {
            effects.push({ kind: "unknown", contractId: contractAddress, keyXdr: key.toXDR("base64"), change: ch.type });
            continue;
          }
          effects.push({
            kind: "position",
            marketId,
            holder,
            before: beforePos,
            after: afterPos,
          });
          continue;
        }
        if (classified) {
          effects.push({
            kind: "contract-aux",
            change: ch.type,
            contract: "marketCore",
            variant: classified.variant,
            marketId: classified.marketId ?? null,
            collateral: classified.collateral,
          });
          continue;
        }
      }

      const contract = contractAddress === CONTRACTS.resolver ? "resolver"
        : contractAddress === CONTRACTS.reasoningRegistry ? "reasoningRegistry"
        : contractAddress === CONTRACTS.treasury ? "treasury"
        : null;
      if (contract) {
        const variant = dataKeyName(keyVal) ?? "Instance";
        const parts = keyVal.switch().name === "scvVec" ? keyVal.vec() : null;
        const marketId = contract === "resolver" && cd.durability().name === "persistent" &&
          parts?.length === 2 && parts[1].switch().name === "scvU64"
          ? BigInt(parts[1].u64().toString()) : null;
        const before = ch.before?.data().contractData().val();
        const after = ch.after?.data().contractData().val();
        effects.push({
          kind: "contract-aux", contract, variant, marketId, change: ch.type,
          before: before ? scValToNative(before) : null,
          after: after ? scValToNative(after) : null,
        });
        continue;
      }

      effects.push({ kind: "unknown", contractId: contractAddress, keyXdr: key.toXDR("base64"), change: ch.type });
      continue;
    }

    effects.push({
      kind: "unknown",
      contractId: null,
      keyXdr: key.toXDR("base64"),
      change: ch.type,
    });
  }

  return effects;
}

export function summarizeEffects(effects: Effect[], source: string): EffectSummary {
  const auxWrites: AuxEffect[] = [];
  let sourceUsdcDelta = 0n;
  const sourceSharesDeltas: { marketId: bigint; yesDelta: bigint; noDelta: bigint }[] = [];
  const marketDeltas: { marketId: bigint; reserveYesDelta: bigint; reserveNoDelta: bigint }[] = [];
  const otherUsdcDeltas: { holder: string; delta: bigint }[] = [];
  const otherPositionChanges: { marketId: bigint; holder: string }[] = [];
  const unknownWrites: { contractId: string | null; keyXdr: string }[] = [];

  for (const eff of effects) {
    if (eff.kind === "contract-aux") {
      auxWrites.push(eff);
    } else if (eff.kind === "usdc-balance") {
      const delta = eff.after - eff.before;
      if (eff.holder === source) {
        sourceUsdcDelta += delta;
      } else {
        otherUsdcDeltas.push({ holder: eff.holder, delta });
      }
    } else if (eff.kind === "position") {
      if (eff.holder === source) {
        sourceSharesDeltas.push({
          marketId: eff.marketId,
          yesDelta: eff.after.yes - eff.before.yes,
          noDelta: eff.after.no - eff.before.no,
        });
      } else {
        otherPositionChanges.push({ marketId: eff.marketId, holder: eff.holder });
      }
    } else if (eff.kind === "market") {
      if (eff.before && eff.after) {
        marketDeltas.push({
          marketId: eff.marketId,
          reserveYesDelta: eff.after.reserve_yes - eff.before.reserve_yes,
          reserveNoDelta: eff.after.reserve_no - eff.before.reserve_no,
        });
      }
    } else if (eff.kind === "unknown") {
      unknownWrites.push({ contractId: eff.contractId, keyXdr: eff.keyXdr });
    }
  }

  return {
    auxWrites,
    sourceUsdcDelta,
    sourceSharesDeltas,
    marketDeltas,
    otherUsdcDeltas,
    otherPositionChanges,
    unknownWrites,
  };
}

export function effectsMismatch(message: string): UserFacingError {
  return new UserFacingError({ kind: "effects-mismatch", errorCode: "kind.effects-mismatch", message });
}

function requiredAmount(intent: Record<string, string>, key: string): bigint {
  const value = intent[key];
  if (value === undefined || !/^\d+$/.test(value)) {
    throw effectsMismatch(`Expected a nonnegative integer for ${key}.`);
  }
  return BigInt(value);
}

export function assertUsdcConservation(
  summary: EffectSummary,
  sourceDelta: bigint,
  expectedOtherDeltas: Map<string, bigint>,
): void {
  if (summary.sourceUsdcDelta !== sourceDelta) {
    throw effectsMismatch(`Your USDC changes by ${summary.sourceUsdcDelta}, expected ${sourceDelta}.`);
  }
  const actual = new Map<string, bigint>();
  for (const { holder, delta } of summary.otherUsdcDeltas) {
    actual.set(holder, (actual.get(holder) ?? 0n) + delta);
  }
  for (const holder of new Set([...actual.keys(), ...expectedOtherDeltas.keys()])) {
    const delta = actual.get(holder) ?? 0n;
    const expected = expectedOtherDeltas.get(holder) ?? 0n;
    if (delta !== expected) {
      throw effectsMismatch(`USDC for ${holder} changes by ${delta}, expected ${expected}.`);
    }
  }
}

const tradeAuxWrites = ["OracleV2", "Obs", "Settle", "Band", "LpFees", "Locked"];
export const ALLOWED_AUX_WRITES: Readonly<Record<string, readonly string[]>> = {
  buy: tradeAuxWrites,
  sell: tradeAuxWrites,
  redeem: ["Settle", "Locked"],
  "lp-claim-fees": ["LpFees"],
  "pool-claim": ["Settle", "LpFees", "Locked"],
  "resolver-expire": ["Settle"],
  "resolver-fallback": ["Settle"],
};

function marketFieldsMatch(before: Market, after: Market, allowed: readonly (keyof Market)[]): boolean {
  const encode = (value: unknown) => JSON.stringify(value, (_key, item) =>
    typeof item === "bigint" ? item.toString() : item,
  );
  return Object.keys({ ...before, ...after }).every((key) => {
    const field = key as keyof Market;
    return allowed.includes(field) || encode(before[field]) === encode(after[field]);
  });
}

function resolverState(value: unknown): unknown {
  return Array.isArray(value) && value.length === 1 ? value[0] : null;
}

export function resolveSimulatedEffect(
  kind: "resolver-expire" | "resolver-fallback",
  effects: Effect[],
  marketId: bigint,
): ExpiryEffect {
  const markets = effects.filter((effect) => effect.kind === "market");
  const states = effects.filter((effect): effect is AuxEffect => effect.kind === "contract-aux" &&
    effect.contract === "resolver" && effect.variant === "State" && effect.marketId === marketId);
  if (states.length !== 1) throw effectsMismatch("Expected one resolver state transition.");
  const from = resolverState(states[0].before);
  const to = resolverState(states[0].after);
  if (from === "Expired" || from === "Finalized" || from === "Disputed" || from === to) {
    throw effectsMismatch("Unexpected initial resolver state.");
  }
  if (kind === "resolver-fallback" && markets.length === 0 && to === "HybridFallbackOpen") {
    return { kind: "fallback-opened" };
  }
  const [market] = markets;
  if (markets.length !== 1 || market.marketId !== marketId || !market.before || settlementOf(market.before.status) !== null ||
      !market.after || !marketFieldsMatch(market.before, market.after, ["status"])) {
    throw effectsMismatch("Expected only the reviewed market's status to change.");
  }
  const settlement = settlementOf(market.after.status);
  if (settlement === "void" && to === "Expired" && kind === "resolver-expire") return { kind: "void" };
  if ((settlement === "yes" || settlement === "no") && to === "Finalized") {
    return { kind: "resolve", outcome: settlement === "yes" ? "Yes" : "No" };
  }
  throw effectsMismatch("Market status does not match the resolver state.");
}

export function assertEffectsMatchIntent(
  kind: string,
  intent: Record<string, string>,
  effects: Effect[],
  source: string,
  ctx: { expectedPayout?: bigint; simulatedPayout?: bigint } = {},
): void {
  const summary = summarizeEffects(effects, source);
  for (const effect of summary.auxWrites) {
    const matchesScope = effect.variant === "Locked"
      ? effect.collateral === CONTRACTS.usdc
      : effect.marketId !== null && effect.marketId.toString() === intent.market_id;
    const resolverStateWrite = (kind === "resolver-expire" || kind === "resolver-fallback") &&
      effect.contract === "resolver" && effect.variant === "State";
    if (!matchesScope || (!resolverStateWrite &&
        (effect.contract !== "marketCore" || !ALLOWED_AUX_WRITES[kind]?.includes(effect.variant)))) {
      throw effectsMismatch(`Unexpected ${effect.contract} ${effect.variant} write${effect.marketId === null ? "" : ` for market #${effect.marketId}`} in ${kind}.`);
    }
  }
  if (summary.unknownWrites.length) {
    throw effectsMismatch(`Transaction simulation modifies unknown ledger data (${summary.unknownWrites[0].contractId ?? "unknown"}).`);
  }
  if (summary.otherPositionChanges.length) {
    throw effectsMismatch("Transaction modifies another holder's position.");
  }
  if (kind === "resolver-expire" || kind === "resolver-fallback") {
    if (summary.sourceSharesDeltas.length) throw effectsMismatch("Resolver actions must leave positions unchanged.");
    assertUsdcConservation(summary, 0n, new Map());
    resolveSimulatedEffect(kind, effects, requiredAmount(intent, "market_id"));
    return;
  }
  if (kind === "lp-claim-fees" || kind === "lp-transfer" || kind === "pool-claim") {
    if (summary.sourceSharesDeltas.length) throw effectsMismatch("LP actions must leave positions unchanged.");
    const payout = kind === "lp-transfer" ? 0n : ctx.simulatedPayout;
    if (payout === undefined || payout < 0n) throw effectsMismatch("Missing verified LP payout.");
    assertUsdcConservation(summary, payout, new Map([[CONTRACTS.marketCore, -payout]]));
    const markets = effects.filter((effect) => effect.kind === "market");
    if (kind === "lp-claim-fees") {
      if (markets.length || (payout > 0n && summary.auxWrites.length !== 1)) {
        throw effectsMismatch("Expected only the reviewed market's LP fees to change.");
      }
      return;
    }
    const [market] = markets;
    if (markets.length !== 1 || market.marketId !== requiredAmount(intent, "market_id") ||
        market.before?.creator !== source || !market.after) {
      throw effectsMismatch("Expected one change to the source account's market.");
    }
    if (kind === "lp-transfer") {
      if (market.after.creator !== intent.new_creator || !marketFieldsMatch(market.before, market.after, ["creator"])) {
        throw effectsMismatch("Expected only the reviewed LP recipient to change.");
      }
    } else if (market.before.lp_claimed || !market.after.lp_claimed ||
        !marketFieldsMatch(market.before, market.after, ["lp_claimed", "reserve_yes", "reserve_no", "sets_minted"])) {
      throw effectsMismatch("Expected only the pool claim flag and accounting to change.");
    }
    return;
  }
  if (kind !== "buy" && kind !== "sell" && kind !== "redeem" && kind !== "usdc-transfer") return;

  if (kind === "usdc-transfer") {
    const amount = requiredAmount(intent, "amount");
    if (!intent.to || summary.sourceSharesDeltas.length || effects.some((effect) => effect.kind === "market")) {
      throw effectsMismatch("USDC transfer must name a recipient and leave positions unchanged.");
    }
    assertUsdcConservation(summary, intent.to === source ? 0n : -amount,
      intent.to === source ? new Map() : new Map([[intent.to, amount]]));
    return;
  }

  const marketId = requiredAmount(intent, "market_id");
  if (effects.some((effect) => effect.kind === "market" && effect.marketId !== marketId)) {
    throw effectsMismatch("Simulation modifies a market outside the reviewed trade.");
  }
  const [position] = summary.sourceSharesDeltas;
  if (summary.sourceSharesDeltas.length !== 1 || position.marketId !== marketId) {
    throw effectsMismatch(`Expected one position change on market #${marketId}.`);
  }

  let sourceDelta: bigint;
  if (kind === "redeem") {
    const entry = effects.find((effect) => effect.kind === "position" && effect.holder === source);
    if (entry?.kind !== "position" || entry.after.yes !== 0n || entry.after.no !== 0n ||
        (entry.before.yes === 0n && entry.before.no === 0n) || ctx.expectedPayout === undefined) {
      throw effectsMismatch("Redemption requires a cleared position and a verified payout.");
    }
    sourceDelta = ctx.expectedPayout;
  } else {
    const outcome = intent.outcome?.toLowerCase();
    if (outcome !== "yes" && outcome !== "no") throw effectsMismatch("Trade outcome is missing or invalid.");
    const [shares, opposite] = outcome === "yes"
      ? [position.yesDelta, position.noDelta]
      : [position.noDelta, position.yesDelta];
    if (opposite !== 0n) throw effectsMismatch("Simulation changes the opposite outcome shares.");
    if (kind === "buy") {
      if (shares <= 0n || shares < requiredAmount(intent, "min_shares_out")) {
        throw effectsMismatch("Simulation buys fewer shares than required.");
      }
      sourceDelta = -requiredAmount(intent, "collateral_in");
    } else {
      if (shares >= 0n || -shares > requiredAmount(intent, "max_shares_in")) {
        throw effectsMismatch("Simulation sells an unexpected number of shares.");
      }
      sourceDelta = requiredAmount(intent, "collateral_out");
    }
  }
  assertUsdcConservation(summary, sourceDelta, new Map([[CONTRACTS.marketCore, -sourceDelta]]));
}
