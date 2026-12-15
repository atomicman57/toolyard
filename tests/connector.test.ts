import { expect, it } from "vitest";
import { connectorConfig } from "../packages/cli/src/connector";

it("accepts only an explicit bounded local command allow-list", () => {
  expect(
    connectorConfig({
      local: {
        command: "node",
        args: ["synthetic.mjs"],
        env: { SYNTHETIC: "value" },
      },
    }),
  ).toHaveProperty("local");
  for (const value of [
    null,
    [],
    { local: {} },
    { local: { command: "node", args: "shell command" } },
    { "../escape": { command: "node" } },
    { local: { command: "node", env: { "bad-key": "value" } } },
  ])
    expect(() => connectorConfig(value)).toThrow("Invalid connector config");
});
