import { execFileSync } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, extname, isAbsolute, relative, resolve } from "node:path";
import { XrayToolError } from "./helpers.js";

const MIME_BY_EXT: Record<string, string> = {
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".html": "text/html",
  ".xml": "application/xml",
  ".csv": "text/csv",
  ".pdf": "application/pdf",
  ".har": "application/json",
};

/** Largest evidence file read from disk. */
const MAX_EVIDENCE_BYTES = 50 * 1024 * 1024;

export interface Evidence {
  filename: string;
  mimeType: string;
  data: string;
}

/**
 * Folders local evidence files may be read from. Reading is restricted because a tool call can be
 * steered by untrusted text (e.g. a Jira description): without a fence, `evidence_paths` could be
 * used to upload any file the server can read (keys, tokens, configs) to Xray.
 *
 * Default: the system temp folders. Override with XRAY_EVIDENCE_ROOTS (paths separated by the
 * platform's path delimiter, ":" on macOS/Linux).
 */
export function evidenceRoots(): string[] {
  const configured = process.env.XRAY_EVIDENCE_ROOTS;
  const roots = configured
    ? configured.split(delimiter).map((r) => r.trim())
    : [tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp"]), ...darwinUserTempDir()];
  return [...new Set(roots.filter(Boolean).map((r) => resolve(r)))];
}

let cachedDarwinTemp: string[] | undefined;

/**
 * The macOS per-user temp folder (/var/folders/…/T). MCP hosts usually start servers with a minimal
 * environment without TMPDIR, so os.tmpdir() inside the server falls back to /tmp while the agent
 * writes its files to the per-user folder; ask the OS for it directly.
 */
function darwinUserTempDir(): string[] {
  if (process.platform !== "darwin") return [];
  if (cachedDarwinTemp === undefined) {
    try {
      const dir = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
        encoding: "utf8",
        timeout: 2000,
      }).trim();
      cachedDarwinTemp = dir ? [dir] : [];
    } catch {
      cachedDarwinTemp = [];
    }
  }
  return cachedDarwinTemp;
}

function isInside(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Resolve symlinks of a root; a root that does not exist simply allows nothing. */
async function realRoot(root: string): Promise<string | null> {
  try {
    return await realpath(root);
  } catch {
    return null;
  }
}

/**
 * Resolve a requested evidence path to a real file inside an allowed root, or throw. Symlinks are
 * resolved first, so a link inside an allowed folder cannot point outside it.
 */
export async function resolveEvidencePath(path: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(resolve(path));
  } catch (err) {
    throw new XrayToolError(`Cannot read evidence file ${path}: ${(err as Error).message}`);
  }
  const roots = evidenceRoots();
  const realRoots = (await Promise.all(roots.map(realRoot))).filter((r): r is string => r !== null);
  if (!realRoots.some((root) => isInside(root, real))) {
    throw new XrayToolError(
      `Evidence file ${path} is outside the allowed folders (${roots.join(", ")}). ` +
        "Write evidence to one of them, or allow more with XRAY_EVIDENCE_ROOTS.",
    );
  }
  return real;
}

/** Read files from allowed folders and turn them into Xray AttachmentDataInput evidence (base64). */
export async function filesToEvidence(paths: readonly string[]): Promise<Evidence[]> {
  // Check every path before reading any, so one bad path rejects the whole call.
  const resolved = await Promise.all(paths.map(resolveEvidencePath));
  return Promise.all(
    resolved.map(async (real, i) => {
      const requested = paths[i] ?? real;
      const info = await stat(real);
      if (!info.isFile()) throw new XrayToolError(`Evidence path ${requested} is not a file.`);
      if (info.size > MAX_EVIDENCE_BYTES) {
        throw new XrayToolError(
          `Evidence file ${requested} is ${Math.ceil(info.size / 1024 / 1024)} MB; the limit is ${MAX_EVIDENCE_BYTES / 1024 / 1024} MB.`,
        );
      }
      return {
        filename: basename(requested),
        mimeType: MIME_BY_EXT[extname(requested).toLowerCase()] ?? "application/octet-stream",
        data: (await readFile(real)).toString("base64"),
      };
    }),
  );
}
