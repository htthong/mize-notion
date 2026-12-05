import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const STRICT_TAG_RE = /^v\d+\.\d+\.\d+$/;
const DEFAULT_INSTALLER_NOTE =
  "Bộ cài đặt tự động build từ nhánh `production` (Windows `.exe`/`.msi`, Linux `.AppImage`/`.deb`, macOS `.dmg`, Android `.apk`).";
const DEFAULT_VERIFICATION_NOTE = [
  "### Xác minh bộ cài (Verification)",
  "",
  "Toàn bộ bộ cài được build công khai trên GitHub Actions, đi kèm file checksum `SHA256SUMS.txt` và chứng thực nguồn gốc SLSA (Build Provenance):",
  "",
  "```bash",
  "# 1. Xác minh bộ cài được build trực tiếp từ GitHub Actions của repo này (cần GitHub CLI)",
  "gh attestation verify <installer-file> --repo htthong/mize-notion",
  "",
  "# 2. Kiểm tra mã băm SHA-256 (Linux / macOS)",
  "sha256sum -c SHA256SUMS.txt --ignore-missing",
  "shasum -a 256 -c SHA256SUMS.txt --ignore-missing",
  "```",
  "",
  "Trên Windows PowerShell, bạn có thể đối chiếu mã băm với `SHA256SUMS.txt` bằng:",
  "",
  "```powershell",
  "Get-FileHash <installer-file> -Algorithm SHA256",
  "```",
  "",
  "> **Lưu ý lần chạy đầu:** Trong thời gian chờ hoàn tất chứng chỉ ký số cho Windows/macOS, hệ điều hành có thể hiện cảnh báo nhà phát hành chưa xác minh (Windows SmartScreen: *More info → Run anyway*; macOS Gatekeeper: *System Settings → Privacy & Security → Open Anyway*). Hãy luôn kiểm tra `gh attestation verify` hoặc `SHA256SUMS.txt` trước khi mở.",
].join("\n");

export function parseSemver(raw) {
  const trimmed = String(raw ?? "").trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid SemVer version: "${raw}"`);
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
  };
}

export function formatSemver(parts) {
  return `${parts.major}.${parts.minor}.${parts.patch}`;
}

export function computeAndroidVersionCode(rawVersion) {
  const parts = parseSemver(rawVersion);
  if (parts.major === 0 && parts.minor === 0 && parts.patch === 0) {
    throw new Error(`Version "${rawVersion}" cannot produce a positive Android versionCode.`);
  }
  if (parts.major > 2000 || parts.minor >= 1000 || parts.patch >= 1000) {
    throw new Error(`Version "${rawVersion}" exceeds Android versionCode component bounds.`);
  }
  return parts.major * 1_000_000 + parts.minor * 1_000 + parts.patch;
}

export function compareSemver(a, b) {
  const pa = typeof a === "string" ? parseSemver(a) : a;
  const pb = typeof b === "string" ? parseSemver(b) : b;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  return 0;
}

export function detectBumpFromCommits(commits) {
  let bump = "patch";
  for (const commit of commits) {
    const subject = String(commit?.subject ?? "").trim();
    const body = String(commit?.body ?? "");
    if (/^[a-z]+(?:\([^)]*\))?!:/i.test(subject) || /^BREAKING[ -]CHANGE:/m.test(`${subject}\n${body}`)) {
      return "major";
    }
    if (/^feat(?:\([^)]*\))?:/i.test(subject)) {
      bump = "minor";
    }
  }
  return bump;
}

export function computeNextVersion({ latestTag, manifestVersion, commits, overrideVersion }) {
  const cleanOverride = String(overrideVersion ?? "").trim();
  if (cleanOverride) {
    return {
      version: formatSemver(parseSemver(cleanOverride)),
      bump: "manual",
      baseTag: latestTag ?? null,
    };
  }

  const manifest = parseSemver(manifestVersion);
  if (!latestTag) {
    return {
      version: formatSemver(manifest),
      bump: "initial",
      baseTag: null,
    };
  }

  const base = parseSemver(latestTag);
  if (compareSemver(manifest, base) > 0) {
    return {
      version: formatSemver(manifest),
      bump: "manifest",
      baseTag: latestTag,
    };
  }

  const bump = detectBumpFromCommits(commits);
  if (bump === "major") {
    return {
      version: formatSemver({ major: base.major + 1, minor: 0, patch: 0 }),
      bump,
      baseTag: latestTag,
    };
  }
  if (bump === "minor") {
    return {
      version: formatSemver({ major: base.major, minor: base.minor + 1, patch: 0 }),
      bump,
      baseTag: latestTag,
    };
  }
  return {
    version: formatSemver({ major: base.major, minor: base.minor, patch: base.patch + 1 }),
    bump,
    baseTag: latestTag,
  };
}

export function buildReleaseNotes({ version, baseTag, commits }) {
  const breaking = [];
  const features = [];
  const fixes = [];
  const other = [];

  for (const commit of commits) {
    const subject = String(commit?.subject ?? "").trim();
    const body = String(commit?.body ?? "");
    if (!subject || /^Merge\b/i.test(subject)) continue;

    const isBreaking =
      /^[a-z]+(?:\([^)]*\))?!:/i.test(subject) || /^BREAKING[ -]CHANGE:/m.test(`${subject}\n${body}`);
    if (isBreaking) {
      breaking.push(`- ${subject}`);
    } else if (/^feat(?:\([^)]*\))?:/i.test(subject)) {
      features.push(`- ${subject}`);
    } else if (/^fix(?:\([^)]*\))?:/i.test(subject)) {
      fixes.push(`- ${subject}`);
    } else if (/^(?:perf|refactor|chore|ci|build|test)(?:\([^)]*\))?:/i.test(subject)) {
      other.push(`- ${subject}`);
    }
  }

  const sections = [];
  if (baseTag) {
    sections.push(`Thay đổi từ \`${baseTag}\` đến \`v${version}\`:`);
  } else {
    sections.push(`Phát hành \`v${version}\`:`);
  }

  if (breaking.length > 0) {
    sections.push("", "### Breaking Changes", ...breaking);
  }
  if (features.length > 0) {
    sections.push("", "### Features", ...features);
  }
  if (fixes.length > 0) {
    sections.push("", "### Fixes", ...fixes);
  }
  if (other.length > 0) {
    sections.push("", "### Other Changes", ...other);
  }

  sections.push("", DEFAULT_INSTALLER_NOTE, "", DEFAULT_VERIFICATION_NOTE);
  return sections.join("\n");
}

function replaceOrThrow(content, regex, replacer, label) {
  if (!regex.test(content)) {
    throw new Error(`Could not locate version field in ${label}`);
  }
  return content.replace(regex, replacer);
}

export function applyVersionToFiles(rootDir, rawVersion) {
  const version = formatSemver(parseSemver(rawVersion));
  const updated = [];

  const tauriConfPath = path.join(rootDir, "src-tauri", "tauri.conf.json");
  const tauriConf = fs.readFileSync(tauriConfPath, "utf8");
  const nextTauriConf = replaceOrThrow(
    tauriConf,
    /^(\s*"version":\s*")([^"]+)(")/m,
    `$1${version}$3`,
    "src-tauri/tauri.conf.json"
  );
  fs.writeFileSync(tauriConfPath, nextTauriConf, "utf8");
  updated.push("src-tauri/tauri.conf.json");

  const pkgPath = path.join(rootDir, "package.json");
  const pkg = fs.readFileSync(pkgPath, "utf8");
  const nextPkg = replaceOrThrow(
    pkg,
    /^(\s*"version":\s*")([^"]+)(")/m,
    `$1${version}$3`,
    "package.json"
  );
  fs.writeFileSync(pkgPath, nextPkg, "utf8");
  updated.push("package.json");

  const cargoPath = path.join(rootDir, "Cargo.toml");
  const cargo = fs.readFileSync(cargoPath, "utf8");
  const nextCargo = replaceOrThrow(
    cargo,
    /(\[workspace\.package\][\s\S]*?\r?\nversion\s*=\s*")([^"]+)(")/,
    `$1${version}$3`,
    "Cargo.toml"
  );
  fs.writeFileSync(cargoPath, nextCargo, "utf8");
  updated.push("Cargo.toml");

  const androidConfPath = path.join(rootDir, "src-tauri", "tauri.android.conf.json");
  if (fs.existsSync(androidConfPath)) {
    const versionCode = computeAndroidVersionCode(version);
    const androidConf = fs.readFileSync(androidConfPath, "utf8");
    const nextAndroidConf = replaceOrThrow(
      androidConf,
      /^(\s*"versionCode":\s*)\d+/m,
      `$1${versionCode}`,
      "src-tauri/tauri.android.conf.json"
    );
    fs.writeFileSync(androidConfPath, nextAndroidConf, "utf8");
    updated.push("src-tauri/tauri.android.conf.json");
  }

  return { version, updated };
}

function git(rootDir, args) {
  return execFileSync("git", args, { cwd: rootDir, encoding: "utf8" });
}

function readLatestTag(rootDir) {
  const out = git(rootDir, ["tag", "--list", "v*"]);
  const tags = out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((tag) => STRICT_TAG_RE.test(tag));
  if (tags.length === 0) return null;
  tags.sort((a, b) => compareSemver(b, a));
  return tags[0];
}

function readCommitsSince(rootDir, baseTag) {
  const args = baseTag
    ? ["log", `${baseTag}..HEAD`, "--no-merges", "--format=%s%x1f%b%x1e"]
    : ["log", "-n", "30", "--no-merges", "--format=%s%x1f%b%x1e"];
  const raw = git(rootDir, args);
  return raw
    .split("\x1e")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [subject = "", body = ""] = entry.split("\x1f");
      return { subject: subject.trim(), body: body.trim() };
    });
}

function writeGithubOutput(outputPath, { version, tag, notes }) {
  const delimiter = "__MIZE_RELEASE_NOTES_9F2A__";
  const lines = [
    `version=${version}`,
    `tag=${tag}`,
    `notes<<${delimiter}`,
    notes,
    delimiter,
    "",
  ].join("\n");
  fs.appendFileSync(outputPath, lines, "utf8");
}

function runCli() {
  const args = process.argv.slice(2);
  const rootDir = process.cwd();

  if (args.includes("--resolve")) {
    const overrideIdx = args.indexOf("--override");
    const overrideVersion =
      overrideIdx >= 0 && args[overrideIdx + 1] ? args[overrideIdx + 1] : process.env.OVERRIDE_VERSION;

    const outputIdx = args.indexOf("--github-output");
    const githubOutputPath =
      outputIdx >= 0 && args[outputIdx + 1] ? args[outputIdx + 1] : process.env.GITHUB_OUTPUT;

    const tauriConf = JSON.parse(
      fs.readFileSync(path.join(rootDir, "src-tauri", "tauri.conf.json"), "utf8")
    );
    const manifestVersion = tauriConf.version;
    const latestTag = readLatestTag(rootDir);
    const commits = readCommitsSince(rootDir, latestTag);
    const resolved = computeNextVersion({
      latestTag,
      manifestVersion,
      commits,
      overrideVersion,
    });
    const tag = `v${resolved.version}`;
    const notes = buildReleaseNotes({
      version: resolved.version,
      baseTag: resolved.baseTag,
      commits,
    });

    if (githubOutputPath) {
      writeGithubOutput(githubOutputPath, { version: resolved.version, tag, notes });
    }

    process.stdout.write(JSON.stringify({ ...resolved, tag, notes }, null, 2) + "\n");
    return;
  }

  const applyIdx = args.indexOf("--apply");
  if (applyIdx >= 0) {
    const versionArg =
      args[applyIdx + 1] && !args[applyIdx + 1].startsWith("--")
        ? args[applyIdx + 1]
        : process.env.RELEASE_VERSION;
    if (!versionArg) {
      throw new Error("Missing version argument or RELEASE_VERSION env var for --apply");
    }
    const result = applyVersionToFiles(rootDir, versionArg);
    process.stdout.write(`Applied version ${result.version} to ${result.updated.join(", ")}\n`);
    return;
  }

  throw new Error("Usage: node scripts/release-version.mjs [--resolve | --apply <version>]");
}

const resolvedModulePath = path.resolve(fileURLToPath(import.meta.url));
const resolvedArgPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isDirectEntry = Boolean(
  resolvedArgPath &&
    (process.platform === "win32"
      ? resolvedModulePath.toLowerCase() === resolvedArgPath.toLowerCase()
      : resolvedModulePath === resolvedArgPath)
);

if (isDirectEntry) {
  runCli();
}
