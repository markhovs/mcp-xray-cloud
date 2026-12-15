import { describe, expect, it } from "vitest";
import { jqlKeyIn, jqlQuote, str, strList, strOrNull, toolResult, withWarnings } from "../helpers.js";

describe("str", () => {
  it("returns empty string for null and undefined", () => {
    expect(str(null)).toBe("");
    expect(str(undefined)).toBe("");
  });

  it("returns the string as-is", () => {
    expect(str("hello")).toBe("hello");
  });

  it("converts numbers and booleans to string", () => {
    expect(str(42)).toBe("42");
    expect(str(true)).toBe("true");
  });

  it("joins arrays with commas", () => {
    expect(str(["a", "b", "c"])).toBe("a, b, c");
  });

  it("handles nested arrays recursively", () => {
    expect(str([1, [2, 3]])).toBe("1, 2, 3");
  });

  it("extracts displayName from objects", () => {
    expect(str({ displayName: "Alice" })).toBe("Alice");
  });

  it("extracts name from objects when no displayName", () => {
    expect(str({ name: "Manual" })).toBe("Manual");
  });

  it("extracts value from objects when no displayName or name", () => {
    expect(str({ value: "high" })).toBe("high");
  });

  it("falls back to JSON for unknown objects", () => {
    expect(str({ foo: "bar" })).toBe('{"foo":"bar"}');
  });

  it("prefers displayName over name", () => {
    expect(str({ displayName: "Alice", name: "alice" })).toBe("Alice");
  });
});

describe("toolResult", () => {
  it("carries markdown text and structured content", () => {
    expect(toolResult("hello", { a: 1 })).toEqual({
      content: [{ type: "text", text: "hello" }],
      structuredContent: { a: 1 },
    });
  });
});

describe("strOrNull / strList", () => {
  it("maps empty values to null", () => {
    expect(strOrNull(undefined)).toBeNull();
    expect(strOrNull("")).toBeNull();
    expect(strOrNull({ name: "Open" })).toBe("Open");
  });

  it("normalizes list-ish Jira values", () => {
    expect(strList(undefined)).toEqual([]);
    expect(strList(["a", { name: "b" }])).toEqual(["a", "b"]);
    expect(strList("solo")).toEqual(["solo"]);
  });
});

describe("withWarnings", () => {
  it("appends warnings only when present", () => {
    expect(withWarnings("done", [])).toBe("done");
    expect(withWarnings("done", null)).toBe("done");
    expect(withWarnings("done", ["w1", "w2"])).toBe("done\n\nWarnings: w1, w2");
  });
});

describe("jqlQuote", () => {
  it("wraps plain values in double quotes", () => {
    expect(jqlQuote("OEP-1")).toBe('"OEP-1"');
  });

  it("escapes double quotes and backslashes", () => {
    expect(jqlQuote('a"b\\c')).toBe('"a\\"b\\\\c"');
  });
});

describe("jqlKeyIn", () => {
  it("builds a key-in clause", () => {
    expect(jqlKeyIn(["OEP-1", "OEP-2"])).toBe('key in ("OEP-1", "OEP-2")');
  });
});
