import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript-api";

// A structural lint guard, not an authorization boundary. Database constraints and
// WorkspaceScope repositories enforce ownership. Tests may seed local databases.
export function violations(source, filename) {
  const errors = [];
  const tree = ts.createSourceFile(
    filename,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const sqlMethods = new Set([
    "select",
    "insert",
    "update",
    "delete",
    "prepare",
    "exec",
    "$client",
  ]);
  function visit(node) {
    if (ts.isStringLiteral(node)) {
      const value = node.text;
      if (
        /^(drizzle-orm|@libsql\/client|better-sqlite3|node:sqlite)(\/|$)/.test(
          value,
        ) ||
        /(?:^|\/)db\/(?:src|schema|migrations)(?:\/|$)/.test(value)
      ) {
        errors.push(`${filename}: SQL imports belong in packages/db`);
      }
    }
    if (
      (ts.isPropertyAccessExpression(node) && sqlMethods.has(node.name.text)) ||
      (ts.isElementAccessExpression(node) &&
        ts.isStringLiteral(node.argumentExpression) &&
        sqlMethods.has(node.argumentExpression.text))
    ) {
      errors.push(
        `${filename}: SQL access belongs in scoped packages/db repositories`,
      );
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return errors;
}
function files(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (
      ["node_modules", "dist", ".turbo", ".next", ".wrangler"].includes(
        entry.name,
      )
    )
      return [];
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory()
      ? files(path)
      : /\.[cm]?[jt]sx?$/.test(path) && !/\.(test|spec)\./.test(path)
        ? [path]
        : [];
  });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const errors = [
    ...files("apps"),
    ...files("packages").filter((file) => !file.startsWith("packages/db/")),
  ].flatMap((file) => violations(readFileSync(file, "utf8"), file));
  if (errors.length) {
    process.stderr.write(`${errors.join("\n")}\n`);
    process.exitCode = 1;
  } else process.stdout.write("Database boundaries checked\n");
}
