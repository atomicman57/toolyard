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
  function visit(node) {
    if (
      ts.isStringLiteral(node) &&
      ((ts.isImportDeclaration(node.parent) &&
        node.parent.moduleSpecifier === node) ||
        (ts.isExportDeclaration(node.parent) &&
          node.parent.moduleSpecifier === node) ||
        (ts.isCallExpression(node.parent) &&
          (node.parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.parent.expression) &&
              node.parent.expression.text === "require"))))
    ) {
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
