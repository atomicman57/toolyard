import {
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { repositories } from "@toolyard/db";
import { boundedBody } from "./body";
import { hashApiKey } from "./keys";
import { type Owner, ownerSessions } from "./owner";

const COOKIE = "__Host-toolyard-challenge";
const ATTRIBUTES = "Path=/; Secure; HttpOnly; SameSite=Strict";
const clear = `${COOKIE}=; ${ATTRIBUTES}; Max-Age=0`;
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};
export function ownerPasskeys(origin: string, owner: Owner, workspace: string) {
  const rpID = new URL(origin).hostname;
  const challengeCookie = (request: Request) =>
    request.headers
      .get("Cookie")
      ?.split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${COOKIE}=`))
      ?.slice(COOKIE.length + 1);
  return async (
    request: Request,
    repo: ReturnType<typeof repositories>,
  ): Promise<Response> => {
    const path = new URL(request.url).pathname;
    const sessions = ownerSessions(owner, repo);
    if (path === "/owner/session" && request.method === "GET") {
      const authenticated = await sessions.active(request);
      return Response.json(
        { authenticated },
        { status: authenticated ? 200 : 401, headers },
      );
    }
    if (request.method !== "POST" || request.headers.get("Origin") !== origin)
      return Response.json({ error: "forbidden" }, { status: 403, headers });
    if (path === "/owner/logout") {
      await sessions.close(request);
      return new Response(null, {
        status: 204,
        headers: {
          ...headers,
          "Set-Cookie":
            "__Host-toolyard-owner=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
        },
      });
    }
    const match =
      /^\/owner\/(registration|authentication)\/(options|verify)$/.exec(path);
    if (!match)
      return Response.json({ error: "not_found" }, { status: 404, headers });
    const purpose = match[1] as "registration" | "authentication";
    if (purpose === "registration" && !(await sessions.active(request)))
      return Response.json({ error: "unauthorized" }, { status: 401, headers });
    try {
      const credentialId = await owner.credentialId;
      if (match[2] === "options") {
        const existing = await repo.passkeys.list(credentialId);
        if (purpose === "registration" && existing.length >= 64)
          return Response.json(
            { error: "passkey_limit" },
            { status: 409, headers },
          );
        const options =
          purpose === "registration"
            ? await generateRegistrationOptions({
                rpName: "Toolyard",
                rpID,
                userName: "owner",
                userDisplayName: "Toolyard owner",
                userID: Uint8Array.from(
                  (await hashApiKey(workspace)).match(/../g)!,
                  (byte) => Number.parseInt(byte, 16),
                ),
                attestationType: "none",
                authenticatorSelection: {
                  residentKey: "required",
                  userVerification: "required",
                },
                excludeCredentials: existing.map((key) => ({ id: key.id })),
              })
            : await generateAuthenticationOptions({
                rpID,
                userVerification: "required",
                allowCredentials: existing.map((key) => ({
                  id: key.id,
                  transports: JSON.parse(
                    key.transports,
                  ) as AuthenticatorTransport[],
                })),
              });
        const id = crypto.randomUUID();
        const stored = await repo.passkeys.challenge(
          await hashApiKey(id),
          credentialId,
          options.challenge,
          purpose,
          Date.now() + 300_000,
        );
        if (!stored)
          return Response.json(
            { error: "too_many_challenges" },
            { status: 429, headers: { ...headers, "Retry-After": "60" } },
          );
        return Response.json(options, {
          headers: {
            ...headers,
            "Set-Cookie": `${COOKIE}=${id}; ${ATTRIBUTES}; Max-Age=300`,
          },
        });
      }
      const id = challengeCookie(request);
      if (!id || !/^[a-f0-9-]{36}$/.test(id))
        throw new Error("Missing challenge");
      const challenge = await repo.passkeys.consume(
        await hashApiKey(id),
        credentialId,
        purpose,
      );
      if (!challenge) throw new Error("Invalid challenge");
      const body = JSON.parse(await boundedBody(request, 64 * 1024)) as
        | RegistrationResponseJSON
        | AuthenticationResponseJSON;
      if (purpose === "registration") {
        const verified = await verifyRegistrationResponse({
          response: body as RegistrationResponseJSON,
          expectedChallenge: challenge.challenge,
          expectedOrigin: origin,
          expectedRPID: rpID,
          requireUserVerification: true,
        });
        if (!verified.verified || !verified.registrationInfo)
          throw new Error("Unverified registration");
        const credential = verified.registrationInfo.credential;
        await repo.passkeys.add(
          {
            id: credential.id,
            publicKey: credential.publicKey,
            counter: credential.counter,
            transports: JSON.stringify(credential.transports ?? []),
          },
          credentialId,
        );
        return Response.json(
          { registered: true },
          { headers: { ...headers, "Set-Cookie": clear } },
        );
      }
      const saved = await repo.passkeys.get(body.id, credentialId);
      if (!saved) throw new Error("Unknown credential");
      const verified = await verifyAuthenticationResponse({
        response: body as AuthenticationResponseJSON,
        expectedChallenge: challenge.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: {
          id: saved.id,
          publicKey: saved.publicKey,
          counter: saved.counter,
          transports: JSON.parse(saved.transports) as AuthenticatorTransport[],
        },
      });
      if (
        !verified.verified ||
        !(await repo.passkeys.advance(
          saved.id,
          credentialId,
          saved.counter,
          verified.authenticationInfo.newCounter,
        ))
      )
        throw new Error("Unverified authentication");
      const response = Response.json(
        { authenticated: true },
        { headers: { ...headers, "Set-Cookie": await sessions.create() } },
      );
      response.headers.append("Set-Cookie", clear);
      return response;
    } catch {
      return Response.json(
        { error: "passkey_verification_failed" },
        { status: 400, headers: { ...headers, "Set-Cookie": clear } },
      );
    }
  };
}
