import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { evidenceRoots, filesToEvidence } from "../evidence.js";

// A file that exists but is outside the default evidence folders (system temp).
const outsideFile = fileURLToPath(new URL("../../package.json", import.meta.url));

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "xray-evidence-fence-"));
  await writeFile(join(dir, "ok.json"), '{"ok":true}');
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
afterEach(() => {
  delete process.env.XRAY_EVIDENCE_ROOTS;
});

describe("evidence file fence", () => {
  it("reads files under the system temp folder by default", async () => {
    const [evidence] = await filesToEvidence([join(dir, "ok.json")]);
    expect(evidence).toEqual({
      filename: "ok.json",
      mimeType: "application/json",
      data: Buffer.from('{"ok":true}').toString("base64"),
    });
  });

  it("refuses files outside the allowed folders", async () => {
    await expect(filesToEvidence([outsideFile])).rejects.toThrow(/outside the allowed folders/);
  });

  it("refuses a symlink in temp that points outside", async () => {
    const link = join(dir, "sneaky.json");
    await symlink(outsideFile, link);
    await expect(filesToEvidence([link])).rejects.toThrow(/outside the allowed folders/);
  });

  it("refuses `..` escapes", async () => {
    await expect(filesToEvidence([join(dir, "..", "..", "..", outsideFile)])).rejects.toThrow();
  });

  it("rejects every path when one is not allowed, reading none", async () => {
    await expect(filesToEvidence([join(dir, "ok.json"), outsideFile])).rejects.toThrow(/outside the allowed folders/);
  });

  it("rejects directories", async () => {
    const sub = join(dir, "sub");
    await mkdir(sub, { recursive: true });
    await expect(filesToEvidence([sub])).rejects.toThrow(/is not a file/);
  });

  it("XRAY_EVIDENCE_ROOTS replaces the allowed folders", async () => {
    process.env.XRAY_EVIDENCE_ROOTS = fileURLToPath(new URL("../..", import.meta.url));
    await expect(filesToEvidence([outsideFile])).resolves.toHaveLength(1);
    await expect(filesToEvidence([join(dir, "ok.json")])).rejects.toThrow(/outside the allowed folders/);
    expect(evidenceRoots()).toHaveLength(1);
  });
});
