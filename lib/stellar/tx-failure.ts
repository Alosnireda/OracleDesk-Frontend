import type { rpc, xdr } from "@stellar/stellar-sdk";
import { describeError, type ErrorContract, type TxDescribedError } from "./errors";

export interface FailedTxDecode {
  /** Outer result code, e.g. "txFailed" or "txFeeBumpInnerFailed". */
  resultCode: string;
  /** Set when `resultCode` is a fee-bump wrapper. */
  innerResultCode?: string;
  /** Per-operation codes, e.g. "invokeHostFunctionTrapped" or "changeTrustLowReserve". */
  opResultCodes: string[];
  hostFunctionCode?: string;
  events: xdr.DiagnosticEvent[] | xdr.ContractEvent[];
}

/** Classic op codes, spelled the way describeError's existing patterns expect. */
const OP_CODE_ALIASES: Record<string, string> = {
  changeTrustLowReserve: "op_low_reserve",
  paymentUnderfunded: "op_underfunded",
};

/** XDR accessors throw on an unexpected arm, and this module only runs on failure paths. */
function attempt<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

function opCode(op: xdr.OperationResult): string {
  if (op.switch().name !== "opInner") return op.switch().name;
  return (op.tr().value() as { switch(): { name: string } }).switch().name;
}

/** First non-empty source wins. Order within a source is preserved for error attribution. */
function eventsOf(res: rpc.Api.GetFailedTransactionResponse): FailedTxDecode["events"] {
  if (res.diagnosticEventsXdr?.length) return res.diagnosticEventsXdr;
  const fromMeta = attempt<xdr.DiagnosticEvent[]>(() => {
    const meta = res.resultMetaXdr;
    if (meta.switch() === 4) return meta.v4().diagnosticEvents();
    if (meta.switch() === 3) return meta.v3().sorobanMeta()?.diagnosticEvents() ?? [];
    return [];
  }, []);
  if (fromMeta.length) return fromMeta;
  return attempt(() => res.events?.contractEventsXdr?.flat() ?? [], []);
}

export function decodeFailedTransaction(res: rpc.Api.GetFailedTransactionResponse): FailedTxDecode {
  const events = eventsOf(res);
  const outer = attempt(() => res.resultXdr.result(), null);
  const resultCode = outer ? attempt(() => outer.switch().name, "unknown") : "unknown";
  const wrapped = resultCode === "txFeeBumpInnerFailed" || resultCode === "txFeeBumpInnerSuccess";
  const inner = wrapped ? attempt(() => outer!.innerResultPair().result().result(), null) : outer;
  // results() throws for arms without operation results, which `attempt` turns into none.
  const opResultCodes = attempt(() => (inner as xdr.TransactionResultResult).results().map(opCode), []);
  return {
    resultCode,
    innerResultCode: wrapped && inner ? attempt<string | undefined>(() => inner.switch().name, undefined) : undefined,
    opResultCodes,
    hostFunctionCode: opResultCodes.find((code) => code.startsWith("invokeHostFunction")),
    events,
  };
}

/** Explains a transaction that reached a ledger and failed. Never includes XDR in the message. */
export function describeFailedTransaction(
  res: rpc.Api.GetFailedTransactionResponse,
  ctx: { contract?: ErrorContract } = {},
): TxDescribedError {
  const decoded = decodeFailedTransaction(res);
  const resultCode = decoded.innerResultCode ?? decoded.resultCode;
  const text = [resultCode, ...decoded.opResultCodes, ...decoded.opResultCodes.map((c) => OP_CODE_ALIASES[c] ?? "")].join(" ");
  const described = describeError(text, {
    contract: ctx.contract,
    simulation: { events: decoded.events },
    errorResult: res.resultXdr,
  });
  return { ...described, submission: "failed-on-chain", resultCode, opResultCode: decoded.opResultCodes[0] };
}
