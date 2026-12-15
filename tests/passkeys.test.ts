import { afterAll, beforeAll, expect, it } from "vitest";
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
