import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  generateChecksums,
  hashFileSha256,
  mergeChecksums,
  parseArtifactPaths,
} from "../scripts/release-checksums.mjs";

function sha256OfString(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

describe("release-checksums helpers", () => {
  it("parses JSON array artifact paths (including Windows backslashes) and newline fallback", () => {
    expect(parseArtifactPaths("")).toEqual([]);
    expect(parseArtifactPaths("   \n  ")).toEqual([]);

    const jsonInput = JSON.stringify([
      "D:\\a\\mize\\Mize-Notion_0.1.0_x64-setup.exe",
      "D:\\a\\mize\\Mize-Notion_0.1.0_x64_en-US.msi",
      "",
    ]);
    expect(parseArtifactPaths(jsonInput)).toEqual([
      "D:\\a\\mize\\Mize-Notion_0.1.0_x64-setup.exe",
      "D:\\a\\mize\\Mize-Notion_0.1.0_x64_en-US.msi",
    ]);

    const newlineInput = "/tmp/app.AppImage\n  /tmp/app.deb  \n\n";
    expect(parseArtifactPaths(newlineInput)).toEqual(["/tmp/app.AppImage", "/tmp/app.deb"]);
  });

  it("generates deterministic GNU-format SHA-256 checksums and skips directories or missing paths", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mize-checksums-"));
    try {
      const bundleDir = path.join(tmp, "Mize-Notion.app");
      fs.mkdirSync(bundleDir, { recursive: true });

      const fileB = path.join(tmp, "z-installer.dmg");
      const fileA = path.join(tmp, "a-installer.exe");
      fs.writeFileSync(fileB, "dmg-content", "utf8");
      fs.writeFileSync(fileA, "exe-content", "utf8");

      const hashA = sha256OfString("exe-content");
      const hashB = sha256OfString("dmg-content");
      expect(hashFileSha256(fileA)).toBe(hashA);

      const out = generateChecksums([
        bundleDir,
        path.join(tmp, "does-not-exist.msi"),
        fileB,
        fileA,
        fileA,
      ]);

      expect(out).toBe(`${hashA}  a-installer.exe\n${hashB}  z-installer.dmg\n`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("throws when no regular artifact files exist or when duplicate basenames conflict", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mize-checksums-err-"));
    try {
      const dirOnly = path.join(tmp, "only-dir");
      fs.mkdirSync(dirOnly, { recursive: true });
      expect(() => generateChecksums([dirOnly, path.join(tmp, "missing.exe")])).toThrow(
        /No regular artifact files/
      );

      const dir1 = path.join(tmp, "one");
      const dir2 = path.join(tmp, "two");
      fs.mkdirSync(dir1, { recursive: true });
      fs.mkdirSync(dir2, { recursive: true });
      const f1 = path.join(dir1, "same-name.bin");
      const f2 = path.join(dir2, "same-name.bin");
      fs.writeFileSync(f1, "payload-1", "utf8");
      fs.writeFileSync(f2, "payload-2", "utf8");

      expect(() => generateChecksums([f1, f2])).toThrow(/Conflicting SHA-256 digests/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("merges multi-OS checksum manifests, deduplicates identical rows, and rejects malformed or conflicting lines", () => {
    const hWin = "a".repeat(64);
    const hMac = "b".repeat(64);
    const hLin = "c".repeat(64);

    const merged = mergeChecksums([
      `${hWin}  Mize-Notion_0.1.0_x64-setup.exe\r\n`,
      `${hLin}  Mize-Notion_0.1.0_amd64.AppImage\n${hWin}  Mize-Notion_0.1.0_x64-setup.exe\n`,
      `${hMac}  Mize-Notion_0.1.0_aarch64.dmg\n`,
    ]);

    expect(merged).toBe(
      [
        `${hMac}  Mize-Notion_0.1.0_aarch64.dmg`,
        `${hLin}  Mize-Notion_0.1.0_amd64.AppImage`,
        `${hWin}  Mize-Notion_0.1.0_x64-setup.exe`,
        "",
      ].join("\n")
    );

    expect(() => mergeChecksums([`${hWin} single-space.exe\n`])).toThrow(/Invalid checksum line/);
    expect(() => mergeChecksums(["   \n\n"])).toThrow(/No valid checksum entries/);
    expect(() =>
      mergeChecksums([`${hWin}  app.dmg\n`, `${hMac}  app.dmg\n`])
    ).toThrow(/Conflicting SHA-256 digests/);
  });
});
