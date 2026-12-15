import { expect, it } from "vitest";
// @ts-expect-error Build tooling is JavaScript and deliberately has no ambient API.
import { demoConfig } from "../scripts/prepare-demo-config.mjs";

const template = {
  name: "toolyard-demo",
  d1_databases: [
    { database_id: "placeholder", database_name: "toolyard-demo" },
  ],
};
const valid = {
  origin: "https://toolyard-demo.synthetic.workers.dev",
  databaseId: "12345678-1234-1234-1234-123456789abc",
  enabled: "false",
};
it("renders a disabled demo-only configuration without changing the template", () => {
  expect(demoConfig(template, valid)).toMatchObject({
    workers_dev: true,
    vars: { DEMO_ENABLED: "false", PUBLIC_ORIGIN: valid.origin },
  });
  expect(template.d1_databases[0]?.database_id).toBe("placeholder");
});
it("refuses owner/custom origins, placeholder resources and implicit enablement", () => {
  for (const values of [
    { ...valid, origin: "https://gateway.example" },
    { ...valid, origin: `${valid.origin}/` },
    { ...valid, databaseId: "00000000-0000-0000-0000-000000000000" },
    { ...valid, enabled: undefined },
  ])
    expect(() => demoConfig(template, values)).toThrow();
});
