import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/server";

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

/** Format a value as a string, or null when absent/empty (for structured output). */
export function strOrNull(val: unknown): string | null {
  const s = str(val);
  return s === "" ? null : s;
}

/** Format a list-ish Jira value (labels, components) as a string array. */
export function strList(val: unknown): string[] {
  if (val === null || val === undefined) return [];
  return Array.isArray(val) ? val.map(str).filter(Boolean) : [str(val)].filter(Boolean);
}

/**
 * Build a tool result carrying both a human-readable markdown rendering (`content`)
 * and the typed payload declared by the tool's outputSchema (`structuredContent`).
 */
export function toolResult<T extends Record<string, unknown>>(text: string, structured: T) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: structured,
  } satisfies CallToolResult;
}

/**
 * A domain failure (unknown key, invalid combination of arguments, …). Thrown from a tool
 * handler, the SDK turns it into an `isError: true` result whose text is the message.
 */
export class XrayToolError extends Error {
  override name = "XrayToolError";
}

/** Append a "Warnings: …" line to markdown when there are any. */
export function withWarnings(md: string, warnings: readonly string[] | null | undefined): string {
  return warnings?.length ? `${md}\n\nWarnings: ${warnings.join(", ")}` : md;
}

/** Quote a value as a JQL string literal, escaping backslashes and double quotes. */
export function jqlQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Build a `key in (...)` JQL clause from issue keys. */
export function jqlKeyIn(keys: readonly string[]): string {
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
