import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyVersionToFiles,
  buildReleaseNotes,
  compareSemver,
  computeAndroidVersionCode,
  computeNextVersion,
  detectBumpFromCommits,
  parseSemver,
} from "../scripts/release-version.mjs";

describe("release-version helpers", () => {
  it("parses and compares SemVer strings with or without v prefix", () => {
    expect(parseSemver("0.1.0")).toEqual({ major: 0, minor: 1, patch: 0 });
    expect(parseSemver("v1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(() => parseSemver("0.1")).toThrow();

    expect(compareSemver("v0.10.0", "v0.2.0")).toBe(1);
    expect(compareSemver("0.1.0", "v0.1.0")).toBe(0);
    expect(compareSemver("0.1.0", "0.2.0")).toBe(-1);
  });

  it("detects major, minor, and patch bumps from Conventional Commits", () => {
    expect(detectBumpFromCommits([{ subject: "fix: tray crash", body: "" }])).toBe("patch");
    expect(detectBumpFromCommits([{ subject: "refactor(core): tidy cache", body: "" }])).toBe("patch");
    expect(
      detectBumpFromCommits([
        { subject: "fix: minor tweak", body: "" },
        { subject: "feat(sync): add page history", body: "" },
      ])
    ).toBe("minor");
    expect(
      detectBumpFromCommits([
        { subject: "feat: add setting", body: "" },
        { subject: "feat!: redesign disk layout", body: "" },
      ])
    ).toBe("major");
    expect(
      detectBumpFromCommits([
        { subject: "refactor: update schema", body: "BREAKING CHANGE: drops legacy index" },
      ])
    ).toBe("major");
  });

  it("computes next version from latest tag, manifest, or manual override", () => {
    expect(
      computeNextVersion({
        latestTag: null,
        manifestVersion: "0.1.0",
        commits: [{ subject: "feat: initial release", body: "" }],
        overrideVersion: "",
      })
    ).toEqual({ version: "0.1.0", bump: "initial", baseTag: null });

    expect(
      computeNextVersion({
        latestTag: "v0.1.0",
        manifestVersion: "0.1.0",
        commits: [{ subject: "fix: button alignment", body: "" }],
      })
    ).toEqual({ version: "0.1.1", bump: "patch", baseTag: "v0.1.0" });

    expect(
      computeNextVersion({
        latestTag: "v0.1.0",
        manifestVersion: "0.1.0",
        commits: [{ subject: "feat(ai): image reading", body: "" }],
      })
    ).toEqual({ version: "0.2.0", bump: "minor", baseTag: "v0.1.0" });

    expect(
      computeNextVersion({
        latestTag: "v0.2.1",
        manifestVersion: "0.2.1",
        commits: [{ subject: "feat!: breaking change", body: "" }],
      })
    ).toEqual({ version: "1.0.0", bump: "major", baseTag: "v0.2.1" });

    expect(
      computeNextVersion({
        latestTag: "v0.1.0",
        manifestVersion: "0.3.0",
        commits: [{ subject: "fix: minor tweak", body: "" }],
      })
    ).toEqual({ version: "0.3.0", bump: "manifest", baseTag: "v0.1.0" });

    expect(
      computeNextVersion({
        latestTag: "v0.1.0",
        manifestVersion: "0.1.0",
        commits: [{ subject: "fix: typo", body: "" }],
        overrideVersion: "v1.0.0",
      })
    ).toEqual({ version: "1.0.0", bump: "manual", baseTag: "v0.1.0" });
  });

  it("builds grouped Vietnamese/Markdown release notes", () => {
    const notes = buildReleaseNotes({
      version: "0.2.0",
      baseTag: "v0.1.0",
      commits: [
        { subject: "Merge pull request #12 from htthong/feat/x", body: "" },
        { subject: "feat(ui): add wide page option", body: "" },
        { subject: "fix(sync): handle empty branch", body: "" },
        { subject: "docs: update readme", body: "" },
      ],
    });
    expect(notes).toContain("Thay đổi từ `v0.1.0` đến `v0.2.0`:");
    expect(notes).toContain("### Features\n- feat(ui): add wide page option");
    expect(notes).toContain("### Fixes\n- fix(sync): handle empty branch");
    expect(notes).toContain("gh attestation verify");
    expect(notes).toContain("SHA256SUMS.txt");
    expect(notes).not.toContain("Merge pull request");
    expect(notes).not.toContain("docs: update readme");
  });

  it("applies version synchronously across tauri.conf.json, package.json, and Cargo.toml", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mize-release-ver-"));
    try {
      fs.mkdirSync(path.join(tmp, "src-tauri"), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, "src-tauri", "tauri.conf.json"),
        '{\n  "productName": "Mize-Notion",\n  "version": "0.1.0"\n}\n',
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmp, "package.json"),
        '{\n  "name": "mize-notion",\n  "version": "0.1.0",\n  "dependencies": { "tauri": "^2.12.0" }\n}\n',
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmp, "Cargo.toml"),
        '[workspace]\nmembers = ["crates/mize-domain"]\n\n[workspace.package]\nedition = "2021"\nversion = "0.1.0"\nlicense = "MIT"\n',
        "utf8"
      );

      const res = applyVersionToFiles(tmp, "0.2.5");
      expect(res.version).toBe("0.2.5");

      expect(JSON.parse(fs.readFileSync(path.join(tmp, "src-tauri", "tauri.conf.json"), "utf8")).version).toBe("0.2.5");
      expect(JSON.parse(fs.readFileSync(path.join(tmp, "package.json"), "utf8")).version).toBe("0.2.5");
      expect(fs.readFileSync(path.join(tmp, "Cargo.toml"), "utf8")).toContain('version = "0.2.5"');

      fs.writeFileSync(
        path.join(tmp, "src-tauri", "tauri.android.conf.json"),
        '{\n  "bundle": {\n    "android": {\n      "minSdkVersion": 26,\n      "versionCode": 1000\n    }\n  }\n}\n',
        "utf8"
      );
      const androidRes = applyVersionToFiles(tmp, "1.2.3");
      expect(androidRes.updated).toContain("src-tauri/tauri.android.conf.json");
      expect(
        JSON.parse(fs.readFileSync(path.join(tmp, "src-tauri", "tauri.android.conf.json"), "utf8"))
          .bundle.android.versionCode
      ).toBe(1002003);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("computes monotonically increasing Android versionCode values from SemVer", () => {
    expect(computeAndroidVersionCode("0.0.1")).toBe(1);
    expect(computeAndroidVersionCode("0.1.0")).toBe(1000);
    expect(computeAndroidVersionCode("0.2.5")).toBe(2005);
    expect(computeAndroidVersionCode("v1.0.0")).toBe(1_000_000);
    expect(computeAndroidVersionCode("1.10.2")).toBe(1_010_002);
    expect(() => computeAndroidVersionCode("0.0.0")).toThrow();
    expect(() => computeAndroidVersionCode("2001.0.0")).toThrow();
    expect(() => computeAndroidVersionCode("1.1000.0")).toThrow();
    expect(() => computeAndroidVersionCode("0.0.1000")).toThrow();
  });
});
