import { calcSell, MathError } from "./generated/fpmm";
import type { Market, Position } from "./generated/market-core";
import type { OutcomeTag } from "./clients";

export type PreflightCode =
  | "Paused"
  | "MarketNotFound"
  | "MarketNotOpen"
  | "MarketClosed"
  | "MarketClosing"
  | "NotFinal"
  | "NothingToRedeem"
  | "InvalidAmount"
  | "InsufficientShares"
  | "InsufficientLiquidity";

export interface PreflightFailure {
  code: PreflightCode;
  message: string;
  contractErrorNumber?: number;
}

export type Preflight =
  | { ok: true }
  | { ok: false; failures: PreflightFailure[] }
  | { ok: "unknown"; missing: string[] };

export interface PreflightInput {
  config: { paused: boolean };
  market: Market | null;
  position: Position;
  ledgerNow: number;
  marketIsStale?: boolean;
  positionIsStale?: boolean;
  marketNotFound?: boolean;
}

const failure = (code: PreflightCode, message: string, contractErrorNumber?: number): Preflight => ({
  ok: false,
  failures: [{ code, message, contractErrorNumber }],
});

const messages: Record<PreflightCode, string> = {
  Paused: "Trading is paused right now. Try again later.",
  MarketNotFound: "This market doesn't exist on-chain.",
  MarketNotOpen: "This market is no longer open for trading.",
  MarketClosed: "This market has closed. Trading has stopped.",
  MarketClosing: "This market closes too soon for a transaction to be signed and submitted.",
  NotFinal: "This market hasn't been resolved yet.",
  NothingToRedeem: "You have nothing to redeem in this market.",
  InvalidAmount: "Enter an amount greater than zero.",
  InsufficientShares: "You don't have enough shares for this sale.",
  InsufficientLiquidity: "There isn't enough liquidity in this market for that amount.",
};

function commonTradeFailures(input: PreflightInput): Preflight | null {
  if (input.config.paused) return failure("Paused", messages.Paused, 2);
  if (input.marketNotFound) return failure("MarketNotFound", messages.MarketNotFound, 7);
  if (input.marketIsStale || input.market === null) {
    return { ok: "unknown", missing: input.marketIsStale ? ["fresh market"] : ["market"] };
  }
  if (input.market.status.tag !== "Open") return failure("MarketNotOpen", messages.MarketNotOpen, 8);
  if (BigInt(input.ledgerNow) >= input.market.close_time) {
    return failure("MarketClosed", messages.MarketClosed, 9);
  }
  return null;
}

export function preflightBuy(input: PreflightInput, collateralIn: bigint): Preflight {
  const common = commonTradeFailures(input);
  if (common) return common;
  if (collateralIn <= 0n) return failure("InvalidAmount", messages.InvalidAmount, 4);
  return { ok: true };
}

export function preflightSell(
  input: PreflightInput,
  outcome: OutcomeTag,
  collateralOut: bigint,
  sharesIn: bigint,
  mathError?: string,
): Preflight {
  const common = commonTradeFailures(input);
  if (common) return common;
  if (input.positionIsStale) return { ok: "unknown", missing: ["fresh position"] };
  if (sharesIn <= 0n) return failure("InvalidAmount", messages.InvalidAmount, 4);

  if (mathError) {
    if (/insufficient liquidity/i.test(mathError)) {
      return failure("InsufficientLiquidity", messages.InsufficientLiquidity, 14);
    }
    return failure("InvalidAmount", messages.InvalidAmount, 4);
  }

  const market = input.market as Market;
  const [rSold, rOther] =
    outcome === "Yes" ? [market.reserve_yes, market.reserve_no] : [market.reserve_no, market.reserve_yes];
  try {
    calcSell(rSold, rOther, collateralOut, BigInt(market.fee_bps));
  } catch (err) {
    if (err instanceof MathError && /insufficient liquidity/i.test(err.message)) {
      return failure("InsufficientLiquidity", messages.InsufficientLiquidity, 14);
    }
    return failure("InvalidAmount", messages.InvalidAmount, 4);
  }

  const held = outcome === "Yes" ? input.position.yes : input.position.no;
  if (held < sharesIn) return failure("InsufficientShares", messages.InsufficientShares, 13);
  return { ok: true };
}

export function preflightRedeem(
  input: Pick<PreflightInput, "market" | "position" | "marketNotFound" | "marketIsStale" | "positionIsStale">,
): Preflight {
  if (input.marketNotFound) return failure("MarketNotFound", messages.MarketNotFound, 7);
  if (input.marketIsStale || input.market === null) return { ok: "unknown", missing: ["market"] };
  if (input.market.status.tag === "Open") return failure("NotFinal", messages.NotFinal);
  if (input.position.yes === 0n && input.position.no === 0n) {
    return input.positionIsStale
      ? { ok: "unknown", missing: ["fresh position"] }
      : failure("NothingToRedeem", messages.NothingToRedeem);
  }
  return { ok: true };
}

export function preflightClosingWindow(
  input: PreflightInput,
  signingWindowSeconds: number,
): Preflight {
  if (input.market === null || input.marketIsStale) return { ok: true };
  if (input.market.close_time - BigInt(input.ledgerNow) < BigInt(signingWindowSeconds)) {
    return failure("MarketClosing", messages.MarketClosing);
  }
  return { ok: true };
}
