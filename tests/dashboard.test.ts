import { expect, it } from "vitest";
import { safeLink, visibleText } from "../apps/dashboard/src/lib/display";

it("makes invisible and bidi controls visible while retaining ordinary definition text", () => {
  expect(visibleText("safe\u202eevil\u200b\u0000")).toBe(
    "safe\\u202eevil\\u200b\\u0000",
  );
  expect(visibleText("plain <script>\nline two")).toBe(
    "plain <script>\nline two",
  );
});
it("links only to plain https addresses", () => {
  expect(safeLink("https://auth.example/authorize?state=1")).toBe(
    "https://auth.example/authorize?state=1",
  );
  for (const value of [
    undefined,
    "",
    "/relative",
    "http://auth.example",
    "javascript:alert(1)",
    " JavaScript:alert(1)",
    "data:text/html,hi",
    "https://user:pass@auth.example",
  ])
    expect(safeLink(value)).toBeUndefined();
});
