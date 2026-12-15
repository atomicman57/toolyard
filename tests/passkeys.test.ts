import { afterAll, beforeAll, expect, it } from "vitest";
import { repositories, workspaceScope } from "../packages/db/src/index";
import { MAX_CHALLENGES } from "../packages/db/src/passkeys";
import { OWNER_TOKEN } from "./fixtures/owner";
import { ownerBrowser } from "./oauth-browser";
import { registryHarness } from "./registry-harness";

let sandbox: Awaited<ReturnType<typeof registryHarness>>;
beforeAll(async () => {
  sandbox = await registryHarness();
}, 30_000);
afterAll(() => sandbox?.dispose());
it("requires owner proof for enrollment and same-origin requests", async () => {
  const response = await sandbox.raw("/owner/registration/options", {
    method: "POST",
    headers: { Origin: "https://gateway.test" },
    body: "{}",
  });
  expect(response.status).toBe(401);
  expect(
    (
      await sandbox.raw("/owner/authentication/options", {
        method: "POST",
        headers: { Origin: "https://evil.example" },
        body: "{}",
      })
    ).status,
  ).toBe(403);
  const browser = ownerBrowser(sandbox);
  await browser.post("/sign-in", { token: OWNER_TOKEN, next: "/enroll" });
  const options = await browser.visit("/owner/registration/options", {
    method: "POST",
    headers: { Origin: "https://gateway.test" },
    body: "{}",
  });
  expect(options.status).toBe(200);
  expect(await options.json()).toMatchObject({
    authenticatorSelection: {
      residentKey: "required",
      userVerification: "required",
    },
    rp: { id: "gateway.test" },
  });
  const bad = await browser.visit("/owner/registration/verify", {
    method: "POST",
    headers: { Origin: "https://gateway.test" },
    body: "{}",
  });
  expect(bad.status).toBe(400);
  expect(sandbox.logs.join("\n")).not.toContain(OWNER_TOKEN);
});
it("removes the stored session on logout, including replay of a copied cookie", async () => {
  const browser = ownerBrowser(sandbox);
  await browser.post("/sign-in", { token: OWNER_TOKEN, next: "/enroll" });
  const cookie = [...browser.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  const logout = await browser.visit("/owner/logout", {
    method: "POST",
    headers: { Origin: "https://gateway.test" },
  });
  expect(logout.status).toBe(204);
  expect(
    (await sandbox.raw("/owner/session", { headers: { Cookie: cookie } }))
      .status,
  ).toBe(401);
});
it("answers 429 without options or a cookie once challenges run out", async () => {
  const ask = () =>
    sandbox.raw("/owner/authentication/options", {
      method: "POST",
      headers: { Origin: "https://gateway.test" },
      body: "{}",
    });
  const repo = repositories(sandbox.db, workspaceScope("workspace-a"));
  const hash = (index: number) => index.toString(16).padStart(64, "0");
  const open = (index: number) =>
    repo.passkeys.challenge(
      hash(index),
      "synthetic",
      "challenge",
      "authentication",
      Date.now() + 60_000,
    );
  for (let index = 0; index < MAX_CHALLENGES; index++) await open(index);
  expect(await open(MAX_CHALLENGES)).toBe(false);
  const refused = await ask();
  expect(refused.status).toBe(429);
  expect(refused.headers.get("Retry-After")).toBe("60");
  expect(refused.headers.get("Set-Cookie")).toBeNull();
  expect(await refused.json()).toEqual({ error: "too_many_challenges" });
  expect(
    await repo.passkeys.consume(hash(0), "synthetic", "authentication"),
  ).toEqual({ challenge: "challenge" });
  expect((await ask()).status).toBe(200);
});
it("stores only a public key's own bytes when it is a view of a larger buffer", async () => {
  const repo = repositories(sandbox.db, workspaceScope("workspace-a"));
  const whole = new Uint8Array([9, 9, 1, 2, 3, 9]);
  await repo.passkeys.add(
    {
      id: "synthetic-view",
      publicKey: whole.subarray(2, 5),
      counter: 0,
      transports: "[]",
    },
    "synthetic",
  );
  expect(
    (await repo.passkeys.get("synthetic-view", "synthetic"))?.publicKey,
  ).toEqual(new Uint8Array([1, 2, 3]));
});
