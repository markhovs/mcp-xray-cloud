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

/** Convert an error into an MCP text result. */
export function errorResult(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return textResult(`Error: ${msg}`);
}
