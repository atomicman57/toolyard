"use client";
import {
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";
import { useEffect, useState } from "react";
export function PasskeyButton({
  mode,
}: {
  mode: "registration" | "authentication";
}) {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  return (
    <div>
      <button
        disabled={!ready || busy}
        type="button"
        onClick={async () => {
          setBusy(true);
          setMessage("");
          try {
            const response = await fetch(`/owner/${mode}/options`, {
              method: "POST",
            });
            if (!response.ok) throw new Error();
            const options = await response.json();
            const credential =
              mode === "registration"
                ? await startRegistration({ optionsJSON: options })
                : await startAuthentication({ optionsJSON: options });
            const verified = await fetch(`/owner/${mode}/verify`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(credential),
            });
            if (!verified.ok) throw new Error();
            window.location.assign("/console/servers");
          } catch {
            setMessage(
              "Sign-in was not completed. Try again or use recovery access.",
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy
          ? "Waiting for your authenticator…"
          : mode === "registration"
            ? "Enroll this passkey"
            : "Sign in with passkey"}
      </button>
      <p role="status">{message}</p>
    </div>
  );
}
