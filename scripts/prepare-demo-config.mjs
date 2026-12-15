import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
/** Render a demo-only config; no network, credentials, deployment or provisioning. */
export function demoConfig(template, values) {
  const { origin, databaseId, enabled } = values;
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    url.protocol !== "https:" ||
    !/^toolyard-demo\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname)
  )
    throw new Error("Expected the demo workers.dev origin");
  if (
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(databaseId) ||
    databaseId === "00000000-0000-0000-0000-000000000000"
  )
    throw new Error("Expected a provisioned demo D1 ID");
  if (enabled !== "true" && enabled !== "false")
    throw new Error("Explicit demo enable value required");
  return {
    ...template,
    workers_dev: true,
    vars: { DEMO_ENABLED: enabled, PUBLIC_ORIGIN: origin },
    d1_databases: template.d1_databases.map((binding) => ({
      ...binding,
      database_id: databaseId,
    })),
  };
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const template = JSON.parse(
    await readFile(
      new URL("../apps/gateway/wrangler.demo.jsonc", import.meta.url),
      "utf8",
    ),
  );
  const config = demoConfig(template, {
    origin: process.env.DEMO_PUBLIC_ORIGIN,
    databaseId: process.env.DEMO_D1_ID,
    enabled: process.env.DEMO_ENABLE,
  });
  await writeFile(
    new URL(
      "../apps/gateway/wrangler.preview.generated.jsonc",
      import.meta.url,
    ),
    `${JSON.stringify(config, null, 2)}\n`,
    { mode: 0o600 },
  );
}
