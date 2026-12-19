/**
 * Finds the `apiClient` calls that validate their response with `schema:`, so
 * the contract suite can require an entry for each (issue #476).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { canonicalRouteKey, normalizePathExpr } from "./gen-api-docs.mjs";

const DEFAULT_ROOT = fileURLToPath(new URL("..", import.meta.url));

const hasSchema = (node) =>
  ts.isObjectLiteralExpression(node) && node.properties.some((p) => p.name?.getText() === "schema");

/** Every path an argument can evaluate to: a literal, a ternary of literals, or a local holding either. */
function pathsOf(node, locals) {
  if (ts.isConditionalExpression(node)) return [...pathsOf(node.whenTrue, locals), ...pathsOf(node.whenFalse, locals)];
  if (ts.isIdentifier(node) && locals.has(node.text)) return pathsOf(locals.get(node.text), new Map());
  const path = normalizePathExpr(node);
  return path ? [path] : [];
}

/** Returns sorted `METHOD /path` keys. Throws when a path cannot be resolved, so no call is skipped. */
export function findSchemaCalls(rootDir = DEFAULT_ROOT) {
  const keys = new Set();
  for (const dir of ["app", "components", "lib"]) {
    let files;
    try {
      files = readdirSync(join(rootDir, dir), { recursive: true, withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of files) {
      const file = join(entry.parentPath, entry.name);
      if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || file.includes(`${sep}__tests__${sep}`)) continue;
      const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
      const locals = new Map();
      const visit = (node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          locals.set(node.name.text, node.initializer);
        }
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.expression.getText() === "apiClient" &&
          node.arguments.some(hasSchema)
        ) {
          const paths = pathsOf(node.arguments[0], locals);
          if (paths.length === 0) {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart());
            throw new Error(`cannot resolve the path of ${relative(rootDir, file)}:${line + 1}`);
          }
          for (const path of paths) keys.add(canonicalRouteKey(node.expression.name.text, path));
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  }
  return [...keys].sort();
}
