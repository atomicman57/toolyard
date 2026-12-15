import { createHash } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  argumentsHash,
  CanonicalJsonError,
  canonicalJson,
  core,
  decide,
  exposedName,
  isRisk,
  MAX_CANONICAL_DEPTH,
  MAX_EXPOSED_NAME,
  matchesGlob,
  type PolicyDecision,
  type PolicyInput,
  type PolicyRule,
  RISKS,
  sha256Hex,
  toolFingerprint,
  toolRisk,
} from "../packages/core/src/index";

/** Rebuilds a JSON value with every object's keys in reverse order. */
function reversed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversed);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, item]) => [key, reversed(item)]),
    );
  return value;
}
const json = fc.jsonValue({ stringUnit: "binary" }) as fc.Arbitrary<unknown>;

describe("canonical JSON", () => {
  it("matches the RFC 8785 example", () => {
    expect(
      canonicalJson({
        // The RFC writes 333333333.33333329; both literals are the same double.
        numbers: [333333333.3333333, 1e30, 4.5, 2e-3, 1e-27],
        string: "\u20ac$\u000f\u000aA'\u0042\u0022\u005c\\\"/",
        literals: [null, true, false],
      }),
    ).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
  });
  it("sorts keys by UTF-16 code unit", () => {
    expect(
      canonicalJson({
        "\u20ac": 1,
        "\r": 2,
        "\ufb33": 3,
        "1": 4,
        "\u{1f600}": 5,
        "\u0080": 6,
        "\u00f6": 7,
      }),
    ).toBe(
      '{"\\r":2,"1":4,"\u0080":6,"\u00f6":7,"\u20ac":1,"\u{1f600}":5,"\ufb33":3}',
    );
  });
  it.each<[unknown, string]>([
    [-0, "0"],
    [1.0, "1"],
    [1e21, "1e+21"],
    [{ b: undefined, a: 1 }, '{"a":1}'],
    [Object.assign(Object.create(null), { a: 1 }), '{"a":1}'],
    [JSON.parse('{"__proto__":1}'), '{"__proto__":1}'],
    // Different text stays different: no Unicode normalization.
    ["\u00e9", '"\u00e9"'],
    ["e\u0301", '"e\u0301"'],
  ])("writes %j as %s", (value, expected) =>
    expect(canonicalJson(value)).toBe(expected),
  );
  it.each<[string, unknown]>([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["undefined", undefined],
    ["a sparse array", new Array(1)],
    ["a bigint", 1n],
    ["a function", () => {}],
    ["a symbol", Symbol("x")],
    ["a date", new Date(0)],
    ["a map", new Map()],
    ["a lone surrogate", "\ud800"],
    ["a lone surrogate key", { "\udc00": 1 }],
  ])("refuses %s", (_name, value) =>
    expect(() => canonicalJson(value)).toThrow(CanonicalJsonError),
  );
  it("bounds nesting, so cycles and hostile depth fail cleanly", () => {
    const nest = (depth: number) => {
      let value: unknown = 1;
      for (let i = 0; i < depth; i++) value = [value];
      return value;
    };
    expect(canonicalJson(nest(MAX_CANONICAL_DEPTH))).toContain("1");
    expect(() => canonicalJson(nest(MAX_CANONICAL_DEPTH + 1))).toThrow(
      "too deep",
    );
    const cycle: Record<string, unknown> = {};
    cycle["self"] = cycle;
    expect(() => canonicalJson(cycle)).toThrow("too deep");
  });
  it("is order-insensitive, idempotent and lossless", () => {
    fc.assert(
      fc.property(json, (value) => {
        fc.pre(!/\p{Surrogate}/u.test(JSON.stringify(value)));
        // JSON.stringify escapes lone surrogates, so look at the parsed text too.
        fc.pre(!/\\u[dD][89a-fA-F]/.test(JSON.stringify(value)));
        const text = canonicalJson(value);
        expect(canonicalJson(reversed(value))).toBe(text);
        expect(canonicalJson(JSON.parse(text))).toBe(text);
        expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(value)));
      }),
      { numRuns: 500 },
    );
  });
});

describe("SHA-256", () => {
  it.each([
    ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    [
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    ],
  ])("matches the FIPS vector for %j", (input, digest) =>
    expect(sha256Hex(input)).toBe(digest),
  );
  it("agrees with node:crypto for every padding length and any Unicode", () => {
    const reference = (value: string) =>
      createHash("sha256").update(value, "utf8").digest("hex");
    for (let length = 0; length <= 130; length++)
      expect(sha256Hex("a".repeat(length))).toBe(reference("a".repeat(length)));
    fc.assert(
      fc.property(
        fc.string({ unit: "binary-ascii", maxLength: 300 }),
        fc.string({ unit: "grapheme", maxLength: 100 }),
        (ascii, text) => {
          expect(sha256Hex(ascii + text)).toBe(reference(ascii + text));
        },
      ),
    );
  });
});

describe("exposed names", () => {
  it("prefixes the slug and keeps readable names as they are", () => {
    expect(exposedName("mail", "send")).toBe("mail__send");
    expect(exposedName("my-mail", "Send_now-2")).toBe("my-mail__Send_now-2");
    const longest = "t".repeat(MAX_EXPOSED_NAME - "mail__".length);
    expect(exposedName("mail", longest)).toBe(`mail__${longest}`);
  });
  it("is stable across releases", () => {
    // Agents persist these names. A change here breaks their configuration.
    expect(exposedName("mail", "send.message")).toBe(
      "mail__send_message_a772bf147fde39cb97c8",
    );
  });
  it.each([
    ["overflow", "mail", "t".repeat(59)],
    ["other characters", "mail", "send.message"],
    ["non-ASCII characters", "mail", "envoyé"],
    ["an ambiguous separator", "a__b", "c"],
    ["a trailing underscore in the slug", "a_", "b"],
    ["an empty tool name", "mail", ""],
    ["an empty slug", "", "send"],
    ["a name posing as a hashed one", "mail", `x_${"0".repeat(20)}`],
  ])("hashes %s", (_case, slug, tool) =>
    expect(exposedName(slug, tool)).toMatch(/^[a-zA-Z0-9_-]*_[0-9a-f]{20}$/),
  );
  it("stops a server from claiming another tool's hashed name", () => {
    const hashed = exposedName("mail", "t".repeat(80));
    const imitation = hashed.slice("mail__".length);
    expect(exposedName("mail", imitation)).not.toBe(hashed);
  });
  it("is deterministic, valid and injective, including near the separator", () => {
    const part = fc.string({
      unit: fc.constantFrom("a", "b", "_", "-", ".", "0"),
      minLength: 0,
      maxLength: 70,
    });
    const short = fc.string({
      unit: fc.constantFrom("a", "_"),
      minLength: 1,
      maxLength: 5,
    });
    const pair = fc.oneof(fc.tuple(short, short), fc.tuple(part, part));
    fc.assert(
      fc.property(pair, pair, ([slugA, toolA], [slugB, toolB]) => {
        const a = exposedName(slugA, toolA);
        expect(a).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
        expect(exposedName(slugA, toolA)).toBe(a);
        if (slugA !== slugB || toolA !== toolB)
          expect(exposedName(slugB, toolB)).not.toBe(a);
      }),
      { numRuns: 5000 },
    );
  });
});

describe("fingerprints", () => {
  const definition = {
    name: "send",
    description: "Send a message",
    inputSchema: { type: "object", properties: { to: { type: "string" } } },
    outputSchema: { type: "object" },
    annotations: { readOnlyHint: false },
  };
  it("is the SHA-256 of the canonical definition", async () => {
    const digest = createHash("sha256")
      .update(canonicalJson(definition))
      .digest("hex");
    expect(toolFingerprint(definition)).toBe(digest);
    expect(await core.fingerprint(definition)).toBe(digest);
  });
  it("ignores key order and unlisted fields", () => {
    expect(
      toolFingerprint({
        ...(reversed(definition) as typeof definition),
        ...({ title: "Renamed" } as object),
      }),
    ).toBe(toolFingerprint(definition));
  });
  it.each<[string, object]>([
    ["name", { name: "send2" }],
    ["description", { description: "Send a message " }],
    ["a hidden character", { description: "Send a message\u200b" }],
    ["inputSchema", { inputSchema: { type: "object" } }],
    ["outputSchema", { outputSchema: undefined }],
    ["annotations", { annotations: { readOnlyHint: true } }],
  ])("changes with %s", (_field, change) =>
    expect(toolFingerprint({ ...definition, ...change })).not.toBe(
      toolFingerprint(definition),
    ),
  );
  it("binds arguments by value", () => {
    expect(argumentsHash({ a: 1, b: [1, 2] })).toBe(
      argumentsHash({ b: [1, 2], a: 1 }),
    );
    for (const other of [
      { a: 1, b: [2, 1] },
      { a: "1", b: [1, 2] },
      { a: 1, b: [1, 2], c: null },
    ])
      expect(argumentsHash(other)).not.toBe(argumentsHash({ a: 1, b: [1, 2] }));
  });
});

describe("risk", () => {
  it.each<[object | undefined, string]>([
    [undefined, "destructive"],
    [{}, "destructive"],
    [{ readOnlyHint: true }, "read"],
    [{ readOnlyHint: true, destructiveHint: false }, "read"],
    [{ readOnlyHint: false, destructiveHint: false }, "write"],
    [{ destructiveHint: false }, "write"],
    [{ destructiveHint: true }, "destructive"],
    // Contradictory and malformed claims resolve to the riskier reading.
    [{ readOnlyHint: true, destructiveHint: true }, "destructive"],
    [{ readOnlyHint: "true" }, "destructive"],
  ])("reads %j as %s", (annotations, risk) =>
    expect(toolRisk(annotations)).toBe(risk),
  );
  it("lets the owner override any hint", () => {
    for (const risk of RISKS)
      expect(toolRisk({ readOnlyHint: true }, risk)).toBe(risk);
    expect(toolRisk({ readOnlyHint: true }, null)).toBe("read");
    expect(isRisk("money")).toBe(true);
    expect(isRisk("Money")).toBe(false);
  });
});

describe("globs", () => {
  it.each<[string, string, boolean]>([
    ["echo", "echo", true],
    ["echo", "Echo", false],
    ["echo", "echo2", false],
    ["echo2", "echo", false],
    ["*", "", true],
    ["*", "a.b", true],
    ["get_*", "get_mail", true],
    ["get_*", "forget_mail", false],
    ["*_mail", "get_mail_mail", true],
    ["a*b*c", "a-b-b-c", true],
    ["a*b*c", "a-b-b-d", false],
    ["?cho", "echo", true],
    ["?cho", "cho", false],
    ["a?", "a", false],
    ["", "", true],
    ["", "a", false],
  ])("%s against %s: %s", (glob, value, expected) =>
    expect(matchesGlob(glob, value)).toBe(expected),
  );
  it("agrees with an equivalent regular expression", () => {
    fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom("a", "b", "*", "?"), maxLength: 8 }),
        fc.string({ unit: fc.constantFrom("a", "b"), maxLength: 10 }),
        (glob, value) => {
          expect(matchesGlob(glob, value)).toBe(
            new RegExp(
              `^${glob.replace(/\*+/g, ".*").replace(/\?/g, ".")}$`,
            ).test(value),
          );
        },
      ),
      { numRuns: 3000 },
    );
  });
  it("stays fast on patterns that make backtracking matchers explode", () => {
    const started = performance.now();
    expect(matchesGlob("a*".repeat(60), `${"a".repeat(5000)}b!`)).toBe(true);
    expect(matchesGlob(`${"a*".repeat(60)}c`, "a".repeat(5000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

type Row = [server: string, tool: string, PolicyDecision, priority?: number];
const rule = ([
  serverGlob,
  toolGlob,
  effect,
  priority = 0,
]: Row): PolicyRule => ({ serverGlob, toolGlob, effect, priority });
const input = (rules: readonly PolicyRule[], risk = "read"): PolicyInput => ({
  agentId: "agent",
  workspaceId: "workspace",
  serverId: "server",
  serverSlug: "bank",
  toolName: "get_balance",
  risk: risk as PolicyInput["risk"],
  rules,
});

describe("policy precedence", () => {
  it.each<[string, Row[], PolicyDecision]>([
    ["no rules: deny", [], "deny"],
    ["nothing matches: deny", [["mail", "*", "allow"]], "deny"],
    ["a single allow", [["bank", "get_balance", "allow"]], "allow"],
    [
      "an exact tool beats a wildcard deny",
      [
        ["bank", "*", "deny"],
        ["bank", "get_balance", "allow"],
      ],
      "allow",
    ],
    [
      "an exact tool deny beats a wildcard allow of any priority",
      [
        ["bank", "*", "allow", 1000],
        ["bank", "get_balance", "deny"],
      ],
      "deny",
    ],
    [
      "an exact server beats a wildcard server",
      [
        ["*", "get_balance", "deny"],
        ["bank", "get_balance", "allow"],
      ],
      "allow",
    ],
    [
      "more literal characters beat fewer",
      [
        ["bank", "get*", "deny"],
        ["bank", "get_bal*", "allow"],
      ],
      "allow",
    ],
    [
      "? beats * with the same literals",
      [
        ["bank", "get_balanc*", "deny"],
        ["bank", "get_balanc?", "allow"],
      ],
      "allow",
    ],
    [
      "deny beats everything at equal specificity, whatever the priority",
      [
        ["bank", "get_balance", "allow", 1000],
        ["bank", "get_balance", "approve", 500],
        ["bank", "get_balance", "deny", 0],
      ],
      "deny",
    ],
    [
      "approve beats allow at equal specificity and priority",
      [
        ["bank", "get_balance", "allow", 5],
        ["bank", "get_balance", "approve", 5],
      ],
      "approve",
    ],
    [
      "priority decides between approve and allow at equal specificity",
      [
        ["bank", "get_balance", "allow", 6],
        ["bank", "get_balance", "approve", 5],
      ],
      "allow",
    ],
    [
      "neither side dominates: a tool-specific deny still denies",
      [
        ["*", "get_balance", "deny"],
        ["bank", "*", "allow", 10],
      ],
      "deny",
    ],
    [
      "neither side dominates: a server-specific deny still denies",
      [
        ["*", "get_balance", "allow", 10],
        ["bank", "*", "deny"],
      ],
      "deny",
    ],
    [
      "an overridden deny has no effect on the rules that override it",
      [
        ["*", "*", "deny"],
        ["*", "get_balance", "allow"],
        ["bank", "*", "approve"],
      ],
      "approve",
    ],
  ])("%s", (_name, rules, expected) => {
    expect(decide(input(rules.map(rule)))).toBe(expected);
    expect(core.decide(input(rules.map(rule).reverse()))).toBe(expected);
  });
  it.each(RISKS.filter((risk) => risk !== "read"))(
    "asks for approval when only a wildcard allows a %s tool",
    (risk) => {
      expect(decide(input([rule(["*", "*", "allow"])], risk))).toBe("approve");
      expect(decide(input([rule(["*", "*", "allow"])], "read"))).toBe("allow");
      // Naming the tool is the owner's explicit choice.
      expect(decide(input([rule(["*", "get_balance", "allow"])], risk))).toBe(
        "allow",
      );
    },
  );
});

describe("policy properties", () => {
  const glob = fc.constantFrom(
    "*",
    "bank",
    "b*",
    "ban?",
    "get_balance",
    "get_*",
    "get_balanc?",
    "other",
  );
  const rules = fc.array(
    fc.record({
      serverGlob: glob,
      toolGlob: glob,
      effect: fc.constantFrom<PolicyDecision>("allow", "deny", "approve"),
      priority: fc.integer({ min: 0, max: 3 }),
    }),
    { maxLength: 8 },
  );
  const risk = fc.constantFrom(...RISKS);
  const strictness = { allow: 0, approve: 1, deny: 2 };
  it("does not depend on rule order or duplicates", () => {
    fc.assert(
      fc.property(
        rules.chain((list) =>
          fc.tuple(
            fc.constant(list),
            fc.shuffledSubarray(list, { minLength: list.length }),
          ),
        ),
        risk,
        ([list, shuffled], level) => {
          const expected = decide(input(list, level));
          expect(decide(input(shuffled, level))).toBe(expected);
          expect(decide(input([...list, ...shuffled], level))).toBe(expected);
        },
      ),
    );
  });
  it("never grants without a matching rule that grants", () => {
    fc.assert(
      fc.property(rules, risk, (list, level) => {
        const decision = decide(input(list, level));
        if (decision !== "deny")
          expect(
            list.some(
              (entry) =>
                entry.effect !== "deny" &&
                matchesGlob(entry.serverGlob, "bank") &&
                matchesGlob(entry.toolGlob, "get_balance"),
            ),
          ).toBe(true);
      }),
    );
  });
  it("is never loosened by an exact deny or by a higher risk", () => {
    fc.assert(
      fc.property(rules, risk, (list, level) => {
        const denied = [...list, rule(["bank", "get_balance", "deny"])];
        expect(decide(input(denied, level))).toBe("deny");
        expect(strictness[decide(input(list, level))]).toBeGreaterThanOrEqual(
          strictness[decide(input(list, "read"))],
        );
      }),
    );
  });
});

it("names lone surrogates without throwing or conflating distinct strings", () => {
  expect(exposedName("server", "\ud800")).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  expect(exposedName("server", "\ud800")).not.toBe(
    exposedName("server", "\ufffd"),
  );
});
