import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CHECKSUM_LINE_RE = /^([a-f0-9]{64})  (.+)$/;
const HASH_READ_CHUNK_BYTES = 1024 * 1024;

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function parseArtifactPaths(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item ?? "").trim()).filter(Boolean);
      }
    } catch {
      // Fall back to newline-delimited list when not valid JSON.
    }
  }

  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function hashFileSha256(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buffer = Buffer.allocUnsafe(HASH_READ_CHUNK_BYTES);
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function formatSortedChecksums(entriesByName) {
  const names = Array.from(entriesByName.keys()).sort(compareAscii);
  if (names.length === 0) {
    throw new Error("No valid entries to format into checksums.");
  }
  return names.map((name) => `${entriesByName.get(name)}  ${name}`).join("\n") + "\n";
}

export function generateChecksums(filePaths) {
  const entries = new Map();

  for (const rawPath of filePaths ?? []) {
    const filePath = String(rawPath ?? "").trim();
    if (!filePath || !fs.existsSync(filePath)) continue;

    const stat = fs.statSync(filePath);
    if (!stat.isFile()) continue;

    const name = path.basename(filePath);
    const digest = hashFileSha256(filePath);
    const existing = entries.get(name);
    if (existing && existing !== digest) {
      throw new Error(
        `Conflicting SHA-256 digests for "${name}": ${existing} vs ${digest}`
      );
    }
    entries.set(name, digest);
  }

  if (entries.size === 0) {
    throw new Error("No regular artifact files found to checksum.");
  }

  return formatSortedChecksums(entries);
}

export function mergeChecksums(contentsList) {
  const entries = new Map();

  for (const content of contentsList ?? []) {
    const lines = String(content ?? "").split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      const match = CHECKSUM_LINE_RE.exec(line);
      if (!match) {
        throw new Error(`Invalid checksum line format: "${line}"`);
      }
      const [, digest, name] = match;
      const existing = entries.get(name);
      if (existing && existing !== digest) {
        throw new Error(
          `Conflicting SHA-256 digests for "${name}": ${existing} vs ${digest}`
        );
      }
      entries.set(name, digest);
    }
  }

  if (entries.size === 0) {
    throw new Error("No valid checksum entries found to merge.");
  }

  return formatSortedChecksums(entries);
}

function collectTxtFilesRecursive(dirPath) {
  if (!fs.existsSync(dirPath)) {
    throw new Error(`Directory not found: ${dirPath}`);
  }
  const results = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTxtFilesRecursive(fullPath));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".txt")) {
      results.push(fullPath);
    }
  }
  results.sort(compareAscii);
  return results;
}

function readOutFlag(args) {
  const idx = args.indexOf("--out");
  if (idx < 0 || !args[idx + 1] || args[idx + 1].startsWith("--")) {
    throw new Error("Missing required --out <path> argument.");
  }
  return path.resolve(args[idx + 1]);
}

function writeChecksumFile(outPath, content) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, content, "utf8");
}

function runCli() {
  const args = process.argv.slice(2);
  const outPath = readOutFlag(args);

  if (args.includes("--from-env")) {
    const raw = process.env.ARTIFACT_PATHS ?? "";
    const paths = parseArtifactPaths(raw);
    const content = generateChecksums(paths);
    writeChecksumFile(outPath, content);
    process.stdout.write(`Wrote checksums to ${outPath}\n`);
    return;
  }

  const filesIdx = args.indexOf("--files");
  if (filesIdx >= 0) {
    const files = [];
    for (let i = filesIdx + 1; i < args.length; i++) {
      if (args[i].startsWith("--")) break;
      files.push(args[i]);
    }
    const content = generateChecksums(files);
    writeChecksumFile(outPath, content);
    process.stdout.write(`Wrote checksums to ${outPath}\n`);
    return;
  }

  const mergeIdx = args.indexOf("--merge");
  if (mergeIdx >= 0) {
    const mergeDir = args[mergeIdx + 1];
    if (!mergeDir || mergeDir.startsWith("--")) {
      throw new Error("Missing directory argument after --merge.");
    }
    const txtFiles = collectTxtFilesRecursive(path.resolve(mergeDir));
    if (txtFiles.length === 0) {
      throw new Error(`No .txt checksum files found in ${mergeDir}`);
    }
    const contents = txtFiles.map((file) => fs.readFileSync(file, "utf8"));
    const merged = mergeChecksums(contents);
    writeChecksumFile(outPath, merged);
    process.stdout.write(`Merged ${txtFiles.length} checksum file(s) to ${outPath}\n`);
    return;
  }

  throw new Error(
    "Usage: node scripts/release-checksums.mjs [--from-env | --files <p1>... | --merge <dir>] --out <path>"
  );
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
