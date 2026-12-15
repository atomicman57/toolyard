"use client";
import type { ReactNode } from "react";
import { useActionState } from "react";
import { perform } from "../lib/actions";
import { safeLink } from "../lib/display";
export function ChangeForm({
  operation,
  children,
  label = "Save",
}: {
  operation: string;
  children?: ReactNode;
  label?: string;
}) {
  const [state, action, pending] = useActionState(perform, { message: "" });
  const link = safeLink(state.url);
  return (
    <form action={action}>
      <input type="hidden" name="operation" value={operation} />
      {children}
      <button disabled={pending} type="submit">
        {pending ? "Saving…" : label}
      </button>
      <p role="status">{state.message}</p>
      {state.key && (
        <details open>
          <summary>One-time agent key — save it privately</summary>
          <output className="secret">{state.key}</output>
        </details>
      )}
      {link && (
        <a href={link} rel="noreferrer">
          Continue to server authorization
        </a>
      )}
      {state.url && !link && (
        <p role="alert">The server's authorization address is not valid.</p>
      )}
    </form>
  );
}
