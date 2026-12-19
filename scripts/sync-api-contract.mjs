#!/usr/bin/env node
/**
 * Snapshots the backend's published contract for the offline suite in
 * e2e/api-contract (issue #476): its JSON Schemas and the response examples
 * documented in docs/api.md.
 *
 * Usage:
 *   node scripts/sync-api-contract.mjs --backend <OracleDesk-Backend dir>   refresh
 *   node scripts/sync-api-contract.mjs --check                              verify, offline
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SNAPSHOT = "e2e/api-contract/snapshot";

const HEADING = /^#### `(?:GET|POST|PUT|PATCH|DELETE) /;
const ROUTE = /`(GET|POST|PUT|PATCH|DELETE) ([^`?\s]+)[^`]*`/g;
const REQUEST = /^Request\b|\bRequest( body)?:/;
const RESPONSE = /\bResponses?\b(?: ?`?(\d{3}))?/;

/**
 * One pass over docs/api.md. A fenced json block under an endpoint heading is
 * that endpoint's response, unless a "Request" line introduced it. Blocks that
 * cannot be recorded are listed in `unparsed`, never dropped.
 */
export function extractResponses(markdown) {
  const responses = {};
  const unparsed = [];
  const lines = markdown.split(/\r?\n/);
  let routes = [];
  let status = "200";
  let isRequest = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("```")) {
      const start = i;
      while (++i < lines.length && !lines[i].startsWith("```"));
      if (!line.startsWith("```json") || routes.length === 0) continue;
      if (!isRequest) {
        let example;
        try {
          example = JSON.parse(lines.slice(start + 1, i).join("\n"));
        } catch {
          example = undefined;
        }
        for (const route of routes) {
          if (example === undefined || responses[route]?.[status] !== undefined) {
            unparsed.push({ route, status, line: start + 1 });
          } else {
            (responses[route] ??= {})[status] = example;
          }
        }
      }
      status = "200";
      isRequest = false;
    } else if (line.startsWith("#")) {
      routes = HEADING.test(line) ? [...line.matchAll(ROUTE)].map((m) => `${m[1]} ${m[2]}`) : [];
      status = "200";
      isRequest = false;
    } else {
      const response = RESPONSE.exec(line);
      if (response) {
        status = response[1] ?? "200";
        isRequest = false;
      } else if (REQUEST.test(line)) {
        isRequest = true;
      }
    }
  }

  const byKey = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    responses: Object.fromEntries(Object.entries(responses).sort(byKey)),
    unparsed: unparsed.sort((a, b) => a.line - b.line || byKey([a.route], [b.route])),
  };
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const toJson = (value) => `${JSON.stringify(value, null, 2)}\n`;
const schemaFiles = (dir) => readdirSync(dir).filter((f) => f.endsWith(".schema.json")).sort();

export function writeSnapshot({ backendDir, backendCommit, rootDir = DEFAULT_ROOT }) {
  const out = join(rootDir, SNAPSHOT);
  const source = join(backendDir, "src", "schemas");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const schemas = {};
  for (const file of schemaFiles(source)) {
    writeFileSync(join(out, file), readFileSync(join(source, file)));
    schemas[file] = sha256(join(out, file));
  }
  writeFileSync(join(out, "responses.json"), toJson(extractResponses(readFileSync(join(backendDir, "docs", "api.md"), "utf8"))));
  writeFileSync(join(out, "meta.json"), toJson({ backendCommit, schemas }));
}

/** Returns the reasons the committed snapshot is stale; empty when it is good. */
export function checkSnapshot(rootDir = DEFAULT_ROOT) {
  const dir = join(rootDir, SNAPSHOT);
  const { backendCommit, schemas } = readJson(join(dir, "meta.json"));
  const pinned = readJson(join(rootDir, "docs", "backend-ref.json")).commit;
  const errors = [];
  if (backendCommit !== pinned) {
    errors.push(`snapshot is from backend ${backendCommit}, but docs/backend-ref.json pins ${pinned}`);
  }
  for (const file of new Set([...Object.keys(schemas), ...schemaFiles(dir)])) {
    let actual;
    try {
      actual = sha256(join(dir, file));
    } catch {
      actual = undefined;
    }
    if (actual !== schemas[file]) errors.push(`${SNAPSHOT}/${file} does not match the copy recorded in meta.json`);
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [flag, value] = process.argv.slice(2);
  if (flag === "--backend" && value) {
    const backendDir = resolve(value);
    const backendCommit = execFileSync("git", ["-C", backendDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    writeSnapshot({ backendDir, backendCommit });
    console.log(`Wrote ${SNAPSHOT} from backend ${backendCommit}. Pin that commit in docs/backend-ref.json.`);
  } else if (flag !== "--check") {
    console.error("usage: sync-api-contract.mjs --backend <dir> | --check");
    process.exit(2);
  }
  const errors = checkSnapshot();
  for (const error of errors) console.error(error);
  if (errors.length > 0) process.exit(1);
  console.log("api-contract snapshot: OK");
}
