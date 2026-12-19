import { describe, expect, it } from "vitest";
import { StrKey, xdr, type rpc } from "@stellar/stellar-sdk";
import { CONTRACTS } from "../config";
import { contractNameFor, describeError, KNOWN_SAC_IDS } from "../errors";
import { decodeFailedTransaction, describeFailedTransaction } from "../tx-failure";
import { evaluateTxStatus, isValidRecord, type TrackedTx } from "../tx-tracker-core";

type Failed = rpc.Api.GetFailedTransactionResponse;

function event(contractId: string, code: number): xdr.DiagnosticEvent {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: StrKey.decodeContract(contractId) as unknown as xdr.Hash,
      type: xdr.ContractEventType.diagnostic(),
      body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({
        topics: [xdr.ScVal.scvSymbol("error")],
        data: xdr.ScVal.scvError(xdr.ScError.sceContract(code)),
      })),
    }),
  });
}

const slippage = event(CONTRACTS.marketCore, 12);
const invoke = (result: xdr.InvokeHostFunctionResult) =>
  xdr.OperationResult.opInner(xdr.OperationResultTr.invokeHostFunction(result));
const trapped = invoke(xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped());

function result(arm: xdr.TransactionResultResult): xdr.TransactionResult {
  return new xdr.TransactionResult({ feeCharged: xdr.Int64.fromString("100"), result: arm, ext: new xdr.TransactionResultExt(0) });
}

const failed = (over: Record<string, unknown> = {}) =>
  ({ status: "FAILED", resultXdr: result(xdr.TransactionResultResult.txFailed([trapped])), ...over }) as unknown as Failed;

const metaV = (version: 3 | 4) => ({
  switch: () => version,
  v3: () => ({ sorobanMeta: () => ({ diagnosticEvents: () => [slippage] }) }),
  v4: () => ({ diagnosticEvents: () => [slippage] }),
});

describe("describeFailedTransaction", () => {
  it.each([
    ["diagnosticEventsXdr", { diagnosticEventsXdr: [slippage] }],
    ["meta v3", { resultMetaXdr: metaV(3) }],
    ["meta v4", { resultMetaXdr: metaV(4) }],
    ["contractEventsXdr", { events: { contractEventsXdr: [[slippage.event()]] } }],
  ])("attributes a contract error read from %s", (_source, over) => {
    expect(describeFailedTransaction(failed(over))).toMatchObject({
      code: "SlippageExceeded",
      contract: "marketCore",
      submission: "failed-on-chain",
      resultCode: "txFailed",
      opResultCode: "invokeHostFunctionTrapped",
    });
  });

  it("unwraps a fee bump", () => {
    const inner = new xdr.InnerTransactionResult({
      feeCharged: xdr.Int64.fromString("100"),
      result: xdr.InnerTransactionResultResult.txFailed([trapped]),
      ext: new xdr.InnerTransactionResultExt(0),
    });
    const resultXdr = result(xdr.TransactionResultResult.txFeeBumpInnerFailed(
      new xdr.InnerTransactionResultPair({ transactionHash: Buffer.alloc(32), result: inner }),
    ));
    expect(decodeFailedTransaction(failed({ resultXdr }))).toMatchObject({
      resultCode: "txFeeBumpInnerFailed",
      innerResultCode: "txFailed",
      opResultCodes: ["invokeHostFunctionTrapped"],
      hostFunctionCode: "invokeHostFunctionTrapped",
    });
  });

  it("does not claim a contract rejection without events", () => {
    const op = invoke(xdr.InvokeHostFunctionResult.invokeHostFunctionResourceLimitExceeded());
    const described = describeFailedTransaction(failed({ resultXdr: result(xdr.TransactionResultResult.txFailed([op])) }));
    expect(described.opResultCode).toBe("invokeHostFunctionResourceLimitExceeded");
    expect(described.kind).not.toBe("contract");
  });

  it("never throws on malformed XDR", () => {
    const broken = () => {
      throw new Error("bad XDR");
    };
    const described = describeFailedTransaction(failed({ resultXdr: { result: broken }, resultMetaXdr: { switch: broken } }));
    expect(described).toMatchObject({ kind: "unknown", resultCode: "unknown", submission: "failed-on-chain" });
  });

  it("persists the codes on the tracked record, which survives a JSON round trip", () => {
    const record: TrackedTx = {
      hash: "a".repeat(64),
      kind: "buy",
      holder: "G".padEnd(56, "A"),
      amounts: {},
      networkPassphrase: "test",
      submittedAt: Date.now(),
      state: "pending",
    };
    const updated = JSON.parse(JSON.stringify(evaluateTxStatus(record, failed({ diagnosticEventsXdr: [slippage] }))));
    expect(updated.error).toMatchObject({ code: "SlippageExceeded", resultCode: "txFailed", opResultCode: "invokeHostFunctionTrapped" });
    expect(isValidRecord(updated, "test")).toBe(true);
  });
});

describe("token attribution", () => {
  const usdc = event(CONTRACTS.usdc, 10);

  it("never reads a text-only token code as a market-core name", () => {
    expect(describeError("HostError: Error(Contract, #10)", "usdc")).toMatchObject({ code: "USDCInsufficientBalance" });
    expect(describeError("HostError: Error(Contract, #13)", "usdc")).toMatchObject({ kind: "no-trustline", action: "enable-usdc" });
    expect(describeError("HostError: Error(Contract, #11)", "usdc").action).toBeUndefined();
  });

  it.each([
    [[usdc, slippage], "marketCore"],
    [[slippage, usdc], "usdc"],
  ])("attributes by the last event's contract id, not by context", (events, contract) => {
    expect(describeError("", { contract: "usdc", simulation: { events } }).contract).toBe(contract);
  });

  it("uses neutral copy for another known or unresolved token contract", () => {
    const other = StrKey.encodeContract(Buffer.alloc(32, 5));
    const unresolved = describeError("", { contract: "usdc", simulation: { events: [event(other, 13)] } });
    expect(unresolved).toMatchObject({ contract: "sac", code: "TokenContractError13", kind: "no-trustline" });
    expect(unresolved.message).not.toContain("USDC");
    expect(unresolved.action).toBeUndefined();

    KNOWN_SAC_IDS.add(other);
    expect(contractNameFor(other)).toBe("sac");
    KNOWN_SAC_IDS.delete(other);
  });
});
