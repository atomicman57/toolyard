# ADR-0010: Owner passkeys and bootstrap recovery

Status: accepted. SimpleWebAuthn verifies attestation and assertions; a virtual
Chromium authenticator exercises the real browser ceremony locally.

The high-entropy owner bearer remains the bootstrap and administrative recovery
credential. Only an already signed-in owner may enroll a passkey. The owner then
uses discoverable WebAuthn credentials for browser login. User verification is
required for both enrollment and authentication; attestation is none, and no
personal user ID or name is stored. RP ID comes from the configured public origin.
The same public origin must serve the dashboard and gateway auth routes.

Challenges are five-minute, purpose-bound, owner-credential-bound D1 records,
addressed by the hash of a random HttpOnly/Secure/SameSite=Strict cookie. Verification
atomically consumes the record before signature verification, making replay fail
regardless of outcome. Origin, RP ID, challenge, signature and user verification
are checked by the library. Counters advance with compare-and-swap. Challenge and
passkey counts are bounded; expired challenges are pruned. Authentication attempts
spend the strict owner budget. Errors are fixed and contain no credential material.

Successful passkey login creates the same 30-minute hashed owner session used for
OAuth consent. Logout removes the stored session, not just the cookie. Browser
sessions cannot directly call the bearer-only admin API or MCP. The dashboard
uses a server-side service binding only after checking the session.

Changing OWNER_TOKEN_SHA256 invalidates sessions and passkeys associated with the
old recovery credential. Re-enroll after recovery/rotation. Back up the owner bearer
and KEKs separately; no password reset or hosted recovery service exists. Treat
local account compromise as credential compromise. Tokens/keys and WebAuthn public
credentials are never returned in diagnostics or provider errors.
