import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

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

/**
 * A list of issue keys (or other strings). Accepts a JSON array or a comma-separated string, so
 * both `["A-1","A-2"]` and `"A-1, A-2"` work; normalize with {@link toList}.
 */
export function listInput(description: string) {
  return z.union([z.array(z.string()), z.string()]).describe(`${description} (array, or comma-separated string)`);
}

/** Normalize a {@link listInput} value: trimmed, non-empty, de-duplicated. */
export function toList(value: string | readonly string[] | undefined): string[] {
  if (value === undefined) return [];
  const items = typeof value === "string" ? value.split(",") : value;
  return [...new Set(items.map((v) => v.trim()).filter(Boolean))];
}

/** Paging inputs shared by list tools. */
export const pagingInput = {
  limit: z.number().int().min(1).max(100).default(50).describe("Page size (1-100)"),
  start: z.number().int().min(0).default(0).describe("Offset of the first result; pass the previous nextStart"),
};

/** Paging outputs shared by list tools. */
export const pagingOutput = {
  total: z.number().describe("Total matching items"),
  start: z.number().describe("Offset of the first returned item"),
  nextStart: z.number().nullable().describe("Offset of the next page, or null when this is the last page"),
};

/** Compute paging output fields from a result page. */
export function pageInfo(total: number, start: number, returned: number) {
  const next = start + returned;
  return { total, start, nextStart: returned > 0 && next < total ? next : null };
}

/** Markdown hint for more pages. */
export function moreHint(page: { nextStart: number | null }): string {
  return page.nextStart === null ? "" : `\n\n_More results: call again with start=${page.nextStart}._`;
}

interface ProgressContext {
  mcpReq: {
    _meta?: { progressToken?: string | number } & Record<string, unknown>;
    notify: (notification: { method: string; params?: Record<string, unknown> }) => Promise<void>;
  };
}

/**
 * Send an MCP progress notification when the client asked for progress (sent a progressToken).
 * Best effort: a failed notification never fails the tool.
 */
export async function reportProgress(ctx: ProgressContext, progress: number, total: number, message: string) {
  const progressToken = ctx.mcpReq._meta?.progressToken;
  if (progressToken === undefined) return;
  try {
    await ctx.mcpReq.notify({
      method: "notifications/progress",
      params: { progressToken, progress, total, message },
    });
  } catch {
    // Progress is advisory.
  }
}
