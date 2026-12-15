import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

/** Format any value into a human-readable string. */
export function str(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  if (typeof val !== "object") return String(val);
  if (Array.isArray(val)) return val.map(str).join(", ");
  const obj = val as Record<string, unknown>;
  if ("displayName" in obj) return String(obj.displayName);
  if ("name" in obj) return String(obj.name);
  if ("value" in obj) return String(obj.value);
  return JSON.stringify(val);
}

/** Wrap a plain string into an MCP text result. */
export function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

/** Convert an error (or error message) into an MCP tool-error result (isError: true). */
export function errorResult(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return { ...textResult(`Error: ${msg}`), isError: true };
}

/** Quote a value as a JQL string literal, escaping backslashes and double quotes. */
export function jqlQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Build a `key in (...)` JQL clause from issue keys. */
export function jqlKeyIn(keys: string[]): string {
  return `key in (${keys.map(jqlQuote).join(", ")})`;
}

/**
 * Tool annotation presets (MCP ToolAnnotations). Clients use these hints to decide
 * which calls need user confirmation. All tools talk to Xray Cloud, so openWorldHint is true.
 */
export const ANNOTATIONS = {
  /** Reads only; no side effects. */
  readOnly: { readOnlyHint: true, openWorldHint: true },
  /** Creates/appends data; never overwrites. Repeating creates duplicates. */
  additive: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  /** Creates links/associations; repeating has no further effect. */
  additiveIdempotent: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  /** Overwrites existing values; repeating with the same args has no further effect. */
  overwrite: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  /** Overwrites existing values and may append data on each call. */
  destructive: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
} satisfies Record<string, ToolAnnotations>;
