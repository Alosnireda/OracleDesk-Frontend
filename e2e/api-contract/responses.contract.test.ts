import { describe, expect, it } from "vitest";
import { canonicalRouteKey } from "../../scripts/gen-api-docs.mjs";
import { findSchemaCalls } from "../../scripts/schema-calls.mjs";
import { checkSnapshot } from "../../scripts/sync-api-contract.mjs";
import { normalizeExample } from "./placeholders";
import { CONTRACT_SCHEMAS, UNDOCUMENTED } from "./schemas";
import snapshot from "./snapshot/responses.json";

const documented = new Map(
  Object.entries(snapshot.responses as Record<string, Record<string, unknown>>).map(([route, statuses]) => {
    const [method, path] = route.split(" ");
    return [canonicalRouteKey(method, path), statuses];
  }),
);

describe("backend response examples", () => {
  it("come from the pinned backend commit", () => {
    expect(checkSnapshot()).toEqual([]);
  });

  for (const [route, { schema, status = 200, known }] of Object.entries(CONTRACT_SCHEMAS)) {
    it(`${route} ${status} ${known ? `still drifts (${known})` : "matches the backend example"}`, () => {
      const example = documented.get(route)?.[status];
      // An example that only appears under `unparsed` fails here too: it is never skipped.
      expect(example, `no parsed ${status} example for ${route}`).toBeDefined();
      const result = schema.safeParse(normalizeExample(example));
      expect(result.success, JSON.stringify(result.error?.issues)).toBe(!known);
    });
  }

  it("cover every schema-validated apiClient call", () => {
    const listed = [...Object.keys(CONTRACT_SCHEMAS), ...UNDOCUMENTED].sort();
    expect(listed).toEqual(findSchemaCalls());
  });

  it.each(UNDOCUMENTED)("%s is still undocumented", (route) => {
    expect(documented.has(route)).toBe(false);
  });
});

describe("contract checks", () => {
  const copyTrade = () => normalizeExample(documented.get("POST /trade/copy")?.["200"]) as { transactionPayload: Record<string, unknown> };

  it("fail a renamed field, naming it", () => {
    const example = copyTrade();
    const { collateralInRaw, ...payload } = example.transactionPayload;
    const result = CONTRACT_SCHEMAS["POST /trade/copy"].schema.safeParse({ ...example, transactionPayload: { ...payload, collateral: collateralInRaw } });
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toContain("transactionPayload.collateralInRaw");
  });

  it("fail an unknown placeholder with its JSON path", () => {
    expect(() => normalizeExample({ a: [{ wallet: "M…" }] })).toThrow("$.a[0].wallet");
  });
});
