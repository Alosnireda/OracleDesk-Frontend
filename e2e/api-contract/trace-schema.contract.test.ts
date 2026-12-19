import { describe, expect, it } from "vitest";
import { parseTrace } from "@/lib/stellar/trace-versions";
import v2 from "./snapshot/trace-v2.schema.json";
import v1 from "./snapshot/trace.schema.json";

const uuid = "00000000-0000-4000-8000-000000000000";
const base = {
  kind: "oracledesk.trace",
  traceId: uuid,
  agentType: "TRADER",
  decisionType: "buy",
  action: "buy",
  market: { backendId: uuid, onChainId: "1" },
  probabilityEstimate: 0.6,
  marketProbability: 0.5,
  edge: 0.1,
  confidenceInterval: { lower: 0.5, upper: 0.7 },
  sourcesUsed: [],
  betFraction: null,
  betSizeUsdc: null,
  hedgeConditions: [],
  agentWallet: null,
  createdAt: "2026-10-07T15:05:00.000Z",
};

const CASES: { name: string; schema: { required: string[] }; document: Record<string, unknown>; known?: string; unreported: string[] }[] = [
  {
    name: "v1",
    schema: v1,
    document: { schemaVersion: 1, ...base },
    // #476 drift 2: the reader accepts a v1 trace that lacks these.
    unreported: [
      "traceId", "agentType", "decisionType", "action", "market", "marketProbability", "edge",
      "confidenceInterval", "sourcesUsed", "betFraction", "betSizeUsdc", "hedgeConditions", "agentWallet", "createdAt",
    ],
  },
  {
    name: "v2",
    schema: v2,
    document: { schemaVersion: 2, ...base, provenance: {}, forecast: null, sizing: null, seedPolicy: null, correlation: null, corroboration: null },
    known: "#476 drift 3: the reader has no handler for backend v2 traces",
    unreported: [],
  },
];

const accepted = (document: unknown) => {
  const view = parseTrace(document);
  return view.format === "backend-v1" && view.issues.length === 0;
};

describe.each(CASES)("trace schema $name", ({ schema, document, known, unreported }) => {
  it("is modelled field for field", () => {
    expect(Object.keys(document).sort()).toEqual([...schema.required].sort());
  });

  it(known ? `is still rejected (${known})` : "is accepted by the trace reader", () => {
    expect(accepted(document)).toBe(!known);
  });

  it.each(schema.required)("without %s", (field) => {
    const { [field]: _removed, ...rest } = document;
    // "Reported" means no longer accepted cleanly; known gaps must still be gaps.
    expect(accepted(rest)).toBe(unreported.includes(field));
  });
});
