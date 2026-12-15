"use client";
import type { ReactNode } from "react";
import { useActionState } from "react";
import { perform } from "../lib/actions";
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
      {state.url && (
        <a href={state.url} rel="noreferrer">
          Continue to server authorization
        </a>
      )}
    </form>
  );
}
