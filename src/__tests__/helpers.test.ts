import { describe, it, expect } from "vitest";
import { str, textResult, errorResult, jqlQuote, jqlKeyIn } from "../helpers.js";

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

describe("textResult", () => {
  it("wraps text in MCP content format", () => {
    const result = textResult("hello");
    expect(result).toEqual({
      content: [{ type: "text", text: "hello" }],
    });
  });

  it("handles empty string", () => {
    const result = textResult("");
    expect(result.content[0].text).toBe("");
  });
});

describe("errorResult", () => {
  it("formats Error instances", () => {
    const result = errorResult(new Error("something broke"));
    expect(result.content[0].text).toBe("Error: something broke");
    expect(result.isError).toBe(true);
  });

  it("formats string errors", () => {
    const result = errorResult("raw error");
    expect(result.content[0].text).toBe("Error: raw error");
  });

  it("formats non-string non-Error values", () => {
    const result = errorResult(404);
    expect(result.content[0].text).toBe("Error: 404");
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
