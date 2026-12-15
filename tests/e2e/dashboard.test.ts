import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as reserveServer } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "@playwright/test";
import { launch } from "chrome-launcher";
import lighthouse from "lighthouse";
import { afterAll, beforeAll, expect, it } from "vitest";
import { OWNER_TOKEN } from "../fixtures/owner";
import { e2eSandbox } from "./support";

let gateway: Awaited<ReturnType<typeof e2eSandbox>>;
let server: ReturnType<typeof createServer>;
let port = 0;
let directory = "";
let origin = "";
beforeAll(async () => {
  const reserve = reserveServer();
  await new Promise<void>((resolve) => reserve.listen(0, "127.0.0.1", resolve));
  port = (reserve.address() as AddressInfo).port;
  await new Promise<void>((resolve) => reserve.close(() => resolve()));
  origin = `https://gateway.test:${port}`;
  directory = await mkdtemp(join(tmpdir(), "toolyard-ui-"));
  await promisify(execFile)("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=gateway.test",
    "-addext",
    "subjectAltName=DNS:gateway.test",
    "-keyout",
    join(directory, "key.pem"),
    "-out",
    join(directory, "cert.pem"),
  ]);
  gateway = await e2eSandbox({
    approvals: true,
    audit: true,
    approvalTtlMs: 600_000,
    origin,
    dashboard: true,
  });
  const worker = await gateway.sandbox.mf.getWorker("dashboard");
  server = createServer(
    {
      key: await readFile(join(directory, "key.pem")),
      cert: await readFile(join(directory, "cert.pem")),
    },
    (request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const headers = new Headers();
        for (const [name, value] of Object.entries(request.headers))
          if (value !== undefined)
            headers.set(name, Array.isArray(value) ? value.join(",") : value);
        headers.set("CF-Connecting-IP", "203.0.113.10");
        const browserOrigin = headers.get("Origin");
        if (browserOrigin !== null) {
          headers.delete("Origin");
          headers.set("x-test-origin", browserOrigin);
        }
        const upstream = await worker.fetch(origin + (request.url ?? "/"), {
          method: request.method ?? "GET",
          headers: Object.fromEntries(headers),
          redirect: "manual",
          ...(chunks.length
            ? { body: new Uint8Array(Buffer.concat(chunks)).buffer }
            : {}),
        });
        response.statusCode = upstream.status;
        for (const [name, value] of upstream.headers)
          if (
            !["set-cookie", "content-length", "transfer-encoding"].includes(
              name,
            )
          )
            response.setHeader(name, value);
        if (upstream.headers.getSetCookie().length)
          response.setHeader("set-cookie", upstream.headers.getSetCookie());
        response.end(Buffer.from(await upstream.arrayBuffer()));
      })().catch(() => {
        response.statusCode = 503;
        response.end();
      });
    },
  );
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );
}, 120_000);
afterAll(async () => {
  if (server)
    await new Promise<void>((resolve) => server.close(() => resolve()));
  await gateway?.dispose();
  if (directory) await rm(directory, { recursive: true, force: true });
});

it("runs the owner journey with a virtual passkey, SDK approval, and audit", async () => {
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--no-proxy-server",
      "--host-resolver-rules=MAP gateway.test 127.0.0.1, MAP * ~NOTFOUND",
    ],
  });
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();

    page.setDefaultTimeout(8000);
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
    await page.goto(origin + "/login");
    const signIn = await page.evaluate(async (token) => {
      const response = await fetch("/sign-in", {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token, next: "/enroll" }),
      });
      return { type: response.type, status: response.status };
    }, OWNER_TOKEN);
    expect(signIn.type).toBe("opaqueredirect");
    await page.goto(origin + "/enroll");
    await page.getByRole("button", { name: "Enroll this passkey" }).click();
    await page.waitForURL("**/console/servers");
    await page.getByText("Add an HTTP server", { exact: true }).click();
    const registration = page.locator("form").filter({
      has: page.locator('input[name="operation"][value="server-add"]'),
    });
    await registration.getByLabel("Server ID").fill("ui-demo");
    await registration.getByLabel("Slug").fill("ui-demo");
    await registration.getByLabel("Display name").fill("UI demo");
    await registration
      .getByLabel("HTTPS MCP URL")
      .fill("https://fake.example/mcp");
    await registration
      .locator('select[name="authKind"]')
      .selectOption("bearer");
    await registration
      .locator('input[name="credential"]')
      .fill("fake-downstream-credential");
    await registration
      .getByRole("button", { name: "Register server", exact: true })
      .click();
    const serverCard = page.locator("article").filter({
      has: page.getByRole("heading", { name: "UI demo", exact: true }),
    });
    await serverCard
      .getByRole("button", { name: "Sync tools", exact: true })
      .click();
    await serverCard.getByText("Saved.", { exact: true }).waitFor();
    await page.getByRole("link", { name: "tools", exact: true }).click();
    const echo = page.locator("article").filter({
      has: page.getByRole("heading", { name: "ui-demo / echo", exact: true }),
    });
    await echo
      .getByRole("button", { name: "Approve this fingerprint" })
      .click();
    await echo.getByText("Approved", { exact: true }).waitFor();
    await page.getByRole("link", { name: "profiles", exact: true }).click();
    await page.getByText("Create a profile", { exact: true }).click();
    await page.getByLabel("Profile name").fill("UI profile");
    await page
      .getByRole("button", { name: "Create profile", exact: true })
      .click();
    const profile = page.locator("article").filter({
      has: page.getByRole("heading", { name: "UI profile", exact: true }),
    });
    await profile.waitFor();
    await profile.locator("summary").click();
    await profile.getByLabel("Server pattern").fill("ui-demo");
    await profile.getByLabel("Tool pattern").fill("echo");
    await profile.locator('select[name="effect"]').selectOption("approve");
    await profile
      .getByRole("button", { name: "Add rule", exact: true })
      .click();
    await profile.getByText(/→ approve/).waitFor();
    await page.getByRole("link", { name: "agents", exact: true }).click();
    await page.getByText("Issue an agent key", { exact: true }).click();
    await page.getByLabel("Agent name").fill("UI agent");
    await page
      .getByRole("button", { name: "Create agent", exact: true })
      .click();
    const key = await page.locator("output.secret").textContent();
    expect(/^ty_(?:live|test)_[A-Za-z0-9_-]{43}$/.test(key ?? "")).toBe(true);
    const agent = page.locator("article").filter({
      has: page.getByRole("heading", { name: "UI agent", exact: true }),
    });
    await agent.getByLabel("UI profile").check();
    await agent.getByRole("button", { name: "Assign profiles" }).click();
    await agent.getByText("Saved.", { exact: true }).waitFor();
    await page
      .getByRole("link", { name: "configuration", exact: true })
      .click();
    await page
      .getByRole("heading", { name: "Client configuration", exact: true })
      .waitFor();
    expect(await page.locator("pre").textContent()).toContain(
      "TOOLYARD_AGENT_KEY",
    );
    const client = await gateway.connect(key!);
    const args = { message: "UI approved synthetic action" };
    const pending = await client.callTool({
      name: "ui-demo__echo",
      arguments: args,
    });
    expect(pending.isError).toBe(true);
    await page.getByRole("link", { name: "approvals", exact: true }).click();
    const approval = page.locator("article").filter({
      has: page.getByRole("heading", { name: "echo", exact: true }),
    });
    const proofDirectory = process.env["TOOLYARD_PROOF_DIR"];
    if (proofDirectory) {
      await mkdir(proofDirectory, { recursive: true });
      await page.screenshot({
        path: join(proofDirectory, "approvals.png"),
        fullPage: true,
      });
    }
    await approval.locator('select[name="decision"]').selectOption("approved");
    await approval.getByRole("button", { name: "Confirm decision" }).click();
    // Decided approvals leave the pending list and stay visible under their status.
    await approval.waitFor({ state: "detached" });
    await page.getByRole("link", { name: "approved", exact: true }).click();
    await approval.getByText("approved", { exact: true }).waitFor();
    expect(
      (await client.callTool({ name: "ui-demo__echo", arguments: args }))
        .isError,
    ).not.toBe(true);
    await page.getByRole("link", { name: "audit", exact: true }).click();
    await page
      .getByText("UI approved synthetic action", { exact: true })
      .count()
      .then((count) => expect(count).toBe(0));
    await page.locator("article").first().waitFor();
    expect(await page.locator("body").textContent()).not.toContain(
      "fake-downstream-credential",
    );
    expect(await page.locator("body").textContent()).not.toContain(OWNER_TOKEN);
    const cookie = (await context.cookies())
      .map((value) => `${value.name}=${value.value}`)
      .join("; ");
    await mkdir(join(directory, "accessibility-browser"), { mode: 0o700 });
    const chrome = await launch({
      chromePath: chromium.executablePath(),
      port: 0,
      logLevel: "silent",
      userDataDir: join(directory, "accessibility-browser"),
      chromeFlags: [
        "--headless=new",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--ignore-certificate-errors",
        "--no-proxy-server",
        "--host-resolver-rules=MAP gateway.test 127.0.0.1, MAP * ~NOTFOUND",
      ],
    });
    try {
      const result = await lighthouse(`${origin}/console/audit`, {
        port: chrome.port,
        onlyCategories: ["accessibility"],
        logLevel: "silent",
        extraHeaders: { Cookie: cookie },
        formFactor: "desktop",
        screenEmulation: { disabled: true },
      });
      if (result?.lhr.runtimeError)
        console.info(
          "Accessibility navigation error",
          result.lhr.runtimeError.code,
          result.lhr.runtimeError.message,
        );
      expect(result?.lhr.runtimeError?.code ?? null).toBe(null);
      const score = result?.lhr.categories["accessibility"]?.score ?? 0;
      if (score < 0.9)
        console.info(
          "Accessibility failures",
          Object.values(result?.lhr.audits ?? {})
            .filter((audit) => audit.score === 0)
            .map((audit) => audit.title),
        );
      console.info(
        `Local console accessibility: ${Math.round(score * 100)}/100`,
      );
      expect(score).toBeGreaterThanOrEqual(0.9);
      if (proofDirectory)
        await writeFile(
          join(proofDirectory, "accessibility.json"),
          JSON.stringify(
            {
              metric: "accessibility",
              score,
              threshold: 0.9,
              engine: "Lighthouse 13.8.0",
              page: "local authenticated audit console",
            },
            null,
            2,
          ) + "\n",
        );
    } finally {
      await chrome.kill();
    }
    const poisoned =
      '<img src=x onerror="globalThis.toolyardPoisoned=true">\u202e';
    await gateway.upstream(`/__change?text=${encodeURIComponent(poisoned)}`);
    await gateway.admin("/servers/ui-demo/sync", {});
    await page.getByRole("link", { name: "tools", exact: true }).click();
    const changed = page.locator("article").filter({
      has: page.getByRole("heading", { name: "ui-demo / echo", exact: true }),
    });
    await changed.getByText("Quarantined", { exact: true }).waitFor();
    await changed
      .getByText("Review definition changes", { exact: true })
      .click();
    expect(await changed.locator("pre").last().textContent()).toContain(
      "\\u202e",
    );
    expect(await changed.locator("img").count()).toBe(0);
    expect(
      await page.evaluate(
        () =>
          (globalThis as unknown as { toolyardPoisoned?: boolean })
            .toolyardPoisoned ?? false,
      ),
    ).toBe(false);
    await expect(
      client.callTool({ name: "ui-demo__echo", arguments: args }),
    ).rejects.toThrow("Tool not found");
  } finally {
    await browser.close();
  }
}, 120_000);
