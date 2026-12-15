import Link from "next/link";
import type { ReactNode } from "react";
import "./style.css";
export const dynamic = "force-dynamic";
export const metadata = {
  title: "Toolyard",
  description: "Your tools, with boundaries.",
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header>
          <Link className="brand" href="/">
            TOOLYARD<span> / owner console</span>
          </Link>
          <Link href="/enroll">Passkeys</Link>
        </header>
        <main>{children}</main>
        <footer>One endpoint. Deliberate permissions.</footer>
      </body>
    </html>
  );
}
