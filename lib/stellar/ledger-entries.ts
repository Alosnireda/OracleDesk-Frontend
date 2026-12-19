import { Address, rpc, xdr } from "@stellar/stellar-sdk";
import { CONTRACTS, RPC_URL } from "./config";
import { marketCore } from "./clients";
import type { Market, Position } from "./generated/market-core";

export interface TradeSnapshot {
  market: Market | null;
  position: Position;
  ledger: number;
  marketLiveUntil: number | null;
  positionLiveUntil: number | null;
}

const DATA_KEY_TYPE = xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name: "DataKey" }));

function contractDataKey(dataKey: unknown): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(CONTRACTS.marketCore).toScAddress(),
      key: marketCore().spec.nativeToScVal(dataKey, DATA_KEY_TYPE),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

export function marketLedgerKey(marketId: bigint): xdr.LedgerKey {
  return contractDataKey({ tag: "Market", values: [marketId] });
}

export function positionLedgerKey(marketId: bigint, holder: string): xdr.LedgerKey {
  return contractDataKey({ tag: "Position", values: [marketId, holder] });
}

export function readUdt<T>(name: "Market" | "Position", val: xdr.ScVal): T {
  const type = xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name }));
  return marketCore().spec.scValToNative<T>(val, type);
}

export function isMarket(value: unknown): value is Market {
  if (!value || typeof value !== "object") return false;
  const market = value as Partial<Market>;
  return (
    typeof market.close_time === "bigint" &&
    typeof market.reserve_yes === "bigint" &&
    typeof market.reserve_no === "bigint" &&
    typeof market.fee_bps === "number" &&
    typeof market.status === "object" &&
    market.status !== null &&
    typeof (market.status as { tag?: unknown }).tag === "string"
  );
}

export function isPosition(value: unknown): value is Position {
  if (!value || typeof value !== "object") return false;
  const position = value as Partial<Position>;
  return typeof position.yes === "bigint" && typeof position.no === "bigint";
}

export function rpcServer(): rpc.Server {
  return new rpc.Server(RPC_URL, { allowHttp: RPC_URL.startsWith("http://") });
}

export async function readTradeSnapshot(
  marketId: bigint,
  holder: string,
  server: rpc.Server,
): Promise<TradeSnapshot> {
  const mKey = marketLedgerKey(marketId);
  const pKey = positionLedgerKey(marketId, holder);
  const response = await server.getLedgerEntries(mKey, pKey);
  const byKey = new Map(response.entries.map((entry) => [entry.key.toXDR("base64"), entry]));
  const marketEntry = byKey.get(mKey.toXDR("base64"));
  const positionEntry = byKey.get(pKey.toXDR("base64"));

  const market = marketEntry
    ? readUdt<unknown>("Market", marketEntry.val.contractData().val())
    : null;
  const position = positionEntry
    ? readUdt<unknown>("Position", positionEntry.val.contractData().val())
    : { yes: 0n, no: 0n };

  if ((market !== null && !isMarket(market)) || !isPosition(position)) {
    throw new Error("Unexpected market-core entry shape");
  }
  return {
    market,
    position,
    ledger: response.latestLedger,
    marketLiveUntil: marketEntry?.liveUntilLedgerSeq ?? null,
    positionLiveUntil: positionEntry?.liveUntilLedgerSeq ?? null,
  };
}
