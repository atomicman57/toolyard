import { chromium } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";
import { OWNER_TOKEN } from "../fixtures/owner";
import { registryHarness } from "../registry-harness";

let sandbox: Awaited<ReturnType<typeof registryHarness>>;
beforeAll(async () => {
  sandbox = await registryHarness();
}, 30_000);
afterAll(() => sandbox?.dispose());
it("enrolls with owner proof, then signs in with a virtual passkey and rejects replay", async () => {
  const script = await build({
    stdin: {
      contents:
        'import {startRegistration,startAuthentication} from "@simplewebauthn/browser"; globalThis.webauthn={startRegistration,startAuthentication};',
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
  });
  const browser = await chromium.launch({
    headless: true,
    args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
  });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== "https://gateway.test")
        throw new Error("Browser attempted external request");
      if (url.pathname === "/") {
        await route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html><body><h1>Local passkey test</h1><script>${script.outputFiles[0]?.text}</script></body></html>`,
        });
        return;
      }
      const response = await sandbox.raw(url.pathname + url.search, {
        method: request.method(),
        headers: await request.allHeaders(),
        ...(request.postData() ? { body: request.postData()! } : {}),
      });
      await route.fulfill({
        status: response.status,
        headers: {
          ...Object.fromEntries(response.headers),
          ...(response.headers.getSetCookie().length
            ? { "set-cookie": response.headers.getSetCookie().join("\n") }
            : {}),
        },
        body: await response.text(),
      });
    });
    await page.goto("https://gateway.test/");
    const result = await page.evaluate(async (token) => {
      const send = async (path: string, body?: unknown) =>
        fetch(path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body ?? {}),
        });
      const forbidden = await send("/owner/registration/options");
      const signed = await fetch("/sign-in", {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token, next: "/enroll" }),
      });
      if (signed.type !== "opaqueredirect" && !signed.ok)
        throw new Error("Token sign-in failed");
      const registrationOptions = await (
        await send("/owner/registration/options")
      ).json();
      const helper = (
        globalThis as unknown as {
          webauthn: {
            startRegistration: (options: unknown) => Promise<unknown>;
            startAuthentication: (options: unknown) => Promise<unknown>;
          };
        }
      ).webauthn;
      const credential = await helper.startRegistration({
        optionsJSON: registrationOptions,
      });
      const registered = await send("/owner/registration/verify", credential);
      await send("/owner/logout");
      const loggedOut = (await fetch("/owner/session")).status;
      const options = await (
        await send("/owner/authentication/options")
      ).json();
      const assertion = await helper.startAuthentication({
        optionsJSON: options,
      });
      const authenticated = await send(
        "/owner/authentication/verify",
        assertion,
      );
      const session = (await fetch("/owner/session")).status;
      const replay = await send("/owner/authentication/verify", assertion);
      return {
        forbidden: forbidden.status,
        registered: registered.status,
        loggedOut,
        authenticated: authenticated.status,
        session,
        replay: replay.status,
      };
    }, OWNER_TOKEN);
    expect(result).toEqual({
      forbidden: 401,
      registered: 200,
      loggedOut: 401,
      authenticated: 200,
      session: 200,
      replay: 400,
    });
  } finally {
    await browser.close();
  }
}, 30_000);
