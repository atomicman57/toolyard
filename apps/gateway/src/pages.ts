import { html } from "hono/html";

/** Server-rendered pages. `html` escapes every interpolated value, which matters
 * here: client names, domains and scopes are chosen by whoever sends the request.
 */
type Markup = ReturnType<typeof html>;

/** No scripts, no external resources, no framing. `form-action` is deliberately
 * absent: browsers apply it to redirects after a submit, and consent ends by
 * redirecting to the client.
 */
export const PAGE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const layout = (title: string, body: Markup) => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Toolyard</title>
<style>
:root { color-scheme: light dark; }
body { font: 1rem/1.5 system-ui, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1rem; }
h1 { font-size: 1.4rem; }
label { display: block; margin: 1rem 0 .25rem; font-weight: 600; }
input, select { font: inherit; width: 100%; padding: .5rem; box-sizing: border-box; }
button { font: inherit; padding: .5rem 1rem; margin: 1rem .5rem 0 0; }
.warning { border-left: .25rem solid #b45309; padding-left: .75rem; }
dt { font-weight: 600; }
dd { margin: 0 0 .5rem; overflow-wrap: anywhere; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;

export function signInPage(next: string, failed: boolean): Markup {
  return layout(
    "Sign in",
    html`<h1>Sign in as the owner</h1>
${failed ? html`<p class="warning" role="alert">That owner token is not right.</p>` : ""}
<form method="post" action="/sign-in">
<input type="hidden" name="next" value="${next}">
<label for="token">Owner token</label>
<input id="token" name="token" type="password" autocomplete="current-password" required autofocus>
<button>Sign in</button>
</form>`,
  );
}

export interface ConsentDetails {
  readonly clientName: string;
  readonly clientDomain?: string | undefined;
  readonly redirectHost: string;
  readonly redirectIsLoopback: boolean;
}
export function consentPage(
  details: ConsentDetails,
  agents: readonly { id: string; name: string; keyPrefix: string }[],
  handle: string,
): Markup {
  return layout(
    "Connect an agent",
    html`<h1>Let ${details.clientName} use your tools?</h1>
<dl>
<dt>Who is asking</dt>
<dd>${
      details.clientDomain
        ? html`An app published by <strong>${details.clientDomain}</strong>.`
        : html`An app that registered itself. Its name is not verified.`
    }</dd>
<dt>Where access is sent</dt>
<dd><strong>${details.redirectHost}</strong></dd>
</dl>
${
  details.redirectIsLoopback
    ? html`<p class="warning">This sends access to an app on your own computer. Continue only if you just started connecting from it.</p>`
    : ""
}
${
  agents.length
    ? html`<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${handle}">
<label for="agent">Connect it as</label>
<select id="agent" name="agent" required>
<option value="">Choose an agent</option>
${agents.map((agent) => html`<option value="${agent.id}">${agent.name} (${agent.keyPrefix})</option>`)}
</select>
<p>It gets that agent's profiles: the same tools, and the same approvals. Revoking the agent disconnects it.</p>
<button name="decision" value="approve">Allow</button>
<button name="decision" value="deny" formnovalidate>Deny</button>
</form>`
    : html`<p class="warning">There is no active agent to connect it as. Create one with <code>POST /admin/agents</code>, then start again from the app.</p>`
}`,
  );
}

export function messagePage(title: string, message: string): Markup {
  return layout(title, html`<h1>${title}</h1><p>${message}</p>`);
}
