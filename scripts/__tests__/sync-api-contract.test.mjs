import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSnapshot, extractResponses, writeSnapshot } from "../sync-api-contract.mjs";
import { findSchemaCalls } from "../schema-calls.mjs";

const fixtures = fileURLToPath(new URL("./fixtures/api-contract/", import.meta.url));
const block = (json) => "```json\n" + json + "\n```\n";

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "api-contract-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("extractResponses", () => {
  it("keys documented responses by route and status, skipping request blocks", () => {
    const { responses, unparsed } = extractResponses(readFileSync(join(fixtures, "api.md"), "utf8"));
    assert.deepEqual(Object.keys(responses), ["POST /auth/challenge", "POST /trade/copy"]);
    assert.equal(responses["POST /auth/challenge"]["200"].expiresAt, "2026-10-07T15:05:00.000Z");
    assert.equal(responses["POST /auth/challenge"]["200"].address, undefined);
    assert.equal(responses["POST /trade/copy"]["200"].transactionPayload.collateralInRaw, "10000000");
    assert.deepEqual(unparsed, []);
  });

  it("lists a block that does not parse, with its line", () => {
    const { responses, unparsed } = extractResponses("#### `GET /a`\nResponse `200`:\n" + block('{ "a": … }'));
    assert.deepEqual(responses, {});
    assert.deepEqual(unparsed, [{ route: "GET /a", status: "200", line: 3 }]);
  });

  it("keeps two statuses under one heading apart", () => {
    const doc = "#### `PATCH /a`\nResponse `200`:\n" + block('{"ok":1}') + "Response `202`:\n" + block('{"ok":2}');
    assert.deepEqual(extractResponses(doc).responses["PATCH /a"], { 200: { ok: 1 }, 202: { ok: 2 } });
  });
});

describe("checkSnapshot", () => {
  it("fails on a commit mismatch and on an edited schema copy", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "backend", "src", "schemas"), { recursive: true });
      mkdirSync(join(dir, "backend", "docs"), { recursive: true });
      mkdirSync(join(dir, "docs"), { recursive: true });
      writeFileSync(join(dir, "backend", "src", "schemas", "trace.schema.json"), "{}");
      cpSync(join(fixtures, "api.md"), join(dir, "backend", "docs", "api.md"));
      writeFileSync(join(dir, "docs", "backend-ref.json"), '{"commit":"abc"}');
      writeSnapshot({ backendDir: join(dir, "backend"), backendCommit: "abc", rootDir: dir });
      assert.deepEqual(checkSnapshot(dir), []);

      writeFileSync(join(dir, "docs", "backend-ref.json"), '{"commit":"def"}');
      writeFileSync(join(dir, "e2e", "api-contract", "snapshot", "trace.schema.json"), '{"x":1}');
      const errors = checkSnapshot(dir);
      assert.equal(errors.length, 2);
      assert.match(errors[0], /pins def/);
      assert.match(errors[1], /trace\.schema\.json/);
    });
  });
});

describe("findSchemaCalls", () => {
  it("reports each schema-validated path, including both ternary branches", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "lib"));
      writeFileSync(
        join(dir, "lib", "a.ts"),
        'const path = x ? "/a/one" : "/a/two";\napiClient.post(path, {}, {}, { schema: S });\napiClient.get("/unchecked");\n',
      );
      assert.deepEqual(findSchemaCalls(dir), ["POST /a/one", "POST /a/two"]);
    });
  });
});
