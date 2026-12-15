import { expect, it } from "vitest";
import { decodeFieldAttribute } from "./html-attribute";

it("decodes form entities once without recursively interpreting escaped input", () => {
  expect(decodeFieldAttribute("a&amp;b&quot;c")).toBe('a&b"c');
  expect(decodeFieldAttribute("&amp;quot; &amp;amp; &unknown;")).toBe(
    "&quot; &amp; &unknown;",
  );
});
