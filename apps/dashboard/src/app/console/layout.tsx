import Link from "next/link";
import type { ReactNode } from "react";
import { requireOwner } from "../../lib/gateway";
export default async function ConsoleLayout({
  children,
}: {
  children: ReactNode;
}) {
  await requireOwner();
  return (
    <>
      <nav aria-label="Console">
        {[
          "servers",
          "tools",
          "agents",
          "profiles",
          "approvals",
          "audit",
          "health",
          "configuration",
        ].map((section) => (
          <Link key={section} href={`/console/${section}`}>
            {section}
          </Link>
        ))}
        <form action="/owner/logout" method="post">
          <button type="submit">Sign out</button>
        </form>
      </nav>
      {children}
    </>
  );
}
