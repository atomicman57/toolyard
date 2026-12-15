"use client";
export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <section>
      <h1>Console unavailable</h1>
      <p>
        The gateway could not complete this request. Your tools remain behind
        their existing permissions.
      </p>
      <button type="button" onClick={reset}>
        Try again
      </button>
    </section>
  );
}
