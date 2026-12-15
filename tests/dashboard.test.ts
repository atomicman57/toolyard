import { expect, it } from "vitest";
import { visibleText } from "../apps/dashboard/src/lib/display";

it("makes invisible and bidi controls visible while retaining ordinary definition text", () => {
  expect(visibleText("safe\u202eevil\u200b\u0000")).toBe(
    "safe\\u202eevil\\u200b\\u0000",
  );
  expect(visibleText("plain <script>\nline two")).toBe(
    "plain <script>\nline two",
  );
});
