import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_PROD_LOC = 1000;
export const MAX_UI_FAN_OUT = 15;

// Existing runtime bridge files in lib/ai/ allowed until moved to a dedicated service layer.
export const LEGACY_LIB_RUNTIME_ALLOWLIST = new Set([
  "lib/ai/chat-history.ts",
  "lib/ai/client-files.ts",
  "lib/ai/pdf-renderer.ts",
]);

// Ratchet ceilings for existing legacy hotspots until BL-37 splits each under MAX_PROD_LOC.
export const LEGACY_HOTSPOT_CEILINGS = {};

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".rs"]);
const IGNORED_DIRS = new Set(["node_modules", "target", "dist", "dist-linux", ".git", "tests"]);

function toPosix(relPath) {
  return relPath.replace(/\\/g, "/");
}

function scanRustRawStringStart(line, idx) {
  if (line[idx] !== "r") return null;
  let j = idx + 1;
  let hashes = 0;
  while (j < line.length && line[j] === "#") {
    hashes += 1;
    j += 1;
  }
  if (j < line.length && line[j] === '"') {
    return { nextIdx: j + 1, hashes };
  }
  return null;
}

function scanRustCharLiteralEnd(line, idx) {
  if (line[idx] !== "'") return -1;
  if (idx + 1 >= line.length) return -1;
  if (line[idx + 1] === "\\") {
    let j = idx + 2;
    while (j < line.length && line[j] !== "'") {
      if (j - idx > 12) return -1;
      j += 1;
    }
    return j < line.length && line[j] === "'" ? j : -1;
  }
  if (idx + 2 < line.length && line[idx + 1] !== "'" && line[idx + 2] === "'") {
    return idx + 2;
  }
  return -1;
}

function scanLinesPreservingStrings(lines, isRust) {
  let inBlockComment = false;
  let rustRawHashes = -1;
  const commentFreeLines = [];
  const codeOnlyLines = [];

  for (const rawLine of lines) {
    let commentFree = "";
    let codeOnly = "";
    let quote = null;
    let i = 0;

    while (i < rawLine.length) {
      const ch = rawLine[i];
      const next = rawLine[i + 1];

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          commentFree += "  ";
          codeOnly += "  ";
          i += 2;
        } else {
          commentFree += " ";
          codeOnly += " ";
          i += 1;
        }
        continue;
      }

      if (rustRawHashes >= 0) {
        if (ch === '"') {
          let matched = 0;
          while (matched < rustRawHashes && rawLine[i + 1 + matched] === "#") {
            matched += 1;
          }
          if (matched === rustRawHashes) {
            const endToken = '"' + "#".repeat(rustRawHashes);
            commentFree += endToken;
            codeOnly += " ".repeat(endToken.length);
            const advance = 1 + rustRawHashes;
            rustRawHashes = -1;
            i += advance;
            continue;
          }
        }
        commentFree += ch;
        codeOnly += " ";
        i += 1;
        continue;
      }

      if (quote) {
        commentFree += ch;
        codeOnly += " ";
        if (ch === "\\" && i + 1 < rawLine.length) {
          commentFree += next;
          codeOnly += " ";
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
        }
        i += 1;
        continue;
      }

      if (ch === "/" && next === "/") {
        break;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        commentFree += "  ";
        codeOnly += "  ";
        i += 2;
        continue;
      }

      if (isRust) {
        const rawStart = scanRustRawStringStart(rawLine, i);
        if (rawStart) {
          rustRawHashes = rawStart.hashes;
          const token = rawLine.slice(i, rawStart.nextIdx);
          commentFree += token;
          codeOnly += " ".repeat(token.length);
          i = rawStart.nextIdx;
          continue;
        }
        const charEnd = scanRustCharLiteralEnd(rawLine, i);
        if (charEnd >= 0) {
          const token = rawLine.slice(i, charEnd + 1);
          commentFree += token;
          codeOnly += " ".repeat(token.length);
          i = charEnd + 1;
          continue;
        }
        if (ch === '"') {
          quote = '"';
          commentFree += ch;
          codeOnly += " ";
          i += 1;
          continue;
        }
      } else if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        commentFree += ch;
        codeOnly += " ";
        i += 1;
        continue;
      }

      commentFree += ch;
      codeOnly += ch;
      i += 1;
    }

    commentFreeLines.push(commentFree);
    codeOnlyLines.push(codeOnly);
  }

  return { commentFreeLines, codeOnlyLines };
}

/**
 * Strips `#[cfg(test)]` items while keeping production line indices aligned (replaced with null).
 */
export function stripRustTestSection(source) {
  const lines = source.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const { codeOnlyLines } = scanLinesPreservingStrings(lines, true);
  const prodLines = [];
  let prodLoc = 0;

  let skippingTest = false;
  let sawBrace = false;
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const code = codeOnlyLines[i];

    if (!skippingTest && /^\s*#\[cfg\(\s*test\s*\)\]/.test(code)) {
      skippingTest = true;
      sawBrace = false;
      braceDepth = 0;
      prodLines.push(null);
      continue;
    }

    if (skippingTest) {
      prodLines.push(null);
      let done = false;
      for (const ch of code) {
        if (ch === "{") {
          sawBrace = true;
          braceDepth += 1;
        } else if (ch === "}") {
          braceDepth = Math.max(0, braceDepth - 1);
          if (sawBrace && braceDepth === 0) {
            done = true;
          }
        } else if (ch === ";" && !sawBrace) {
          done = true;
        }
      }
      if (done) {
        skippingTest = false;
        sawBrace = false;
        braceDepth = 0;
      }
      continue;
    }

    prodLines.push(raw);
    prodLoc += 1;
  }

  return { prodLines, prodLoc };
}

function extractModuleSpecifiers(commentFreeLine) {
  const specs = [];
  const patterns = [
    /(?:^|[\s;}])from\s+["']([^"']+)["']/g,
    /\bimport\s*(?:\(\s*)?["']([^"']+)["']/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of commentFreeLine.matchAll(re)) {
      if (match[1]) specs.push(match[1]);
    }
  }
  return specs;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

function isTypeOnlyImportClause(clause) {
  const trimmed = clause.trim();
  if (/^type\b/.test(trimmed)) return true;
  if (/^\{[\s\S]*\}$/.test(trimmed)) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return true;
    const items = inner
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return items.length > 0 && items.every((item) => /^type\s+/.test(item));
  }
  return false;
}

export function extractRuntimeModuleSpecifiers(commentFreeLines, codeOnlyLines) {
  const joinedCommentFree = commentFreeLines.join("\n");
  const joinedCodeOnly = codeOnlyLines.join("\n");
  const results = [];

  const staticRe =
    /(?:^|[;\n])\s*(?:import|export)\s+(type\b(?:\s*\{[\s\S]*?\}|\s+[A-Za-z0-9_$*]+(?:\s+as\s+[A-Za-z0-9_$]+)?)|\{[\s\S]*?\}|[A-Za-z0-9_$]+(?:\s*,\s*(?:\{[\s\S]*?\}|\*\s+as\s+[A-Za-z0-9_$]+))?|\*\s+as\s+[A-Za-z0-9_$]+)\s+from\s+["']([^"']+)["']/g;
  for (const m of joinedCommentFree.matchAll(staticRe)) {
    const idx = m.index ?? 0;
    const relKw = m[0].search(/\b(?:import|export)\b/);
    const kwIdx = idx + (relKw >= 0 ? relKw : 0);
    if (!/^(?:import|export)\b/.test(joinedCodeOnly.slice(kwIdx))) continue;
    if (isTypeOnlyImportClause(m[1])) continue;
    if (m[2]) {
      results.push({ spec: m[2], line: lineNumberAt(joinedCommentFree, kwIdx) });
    }
  }

  const sideEffectRe = /(?:^|[;\n])\s*import\s+["']([^"']+)["']/g;
  for (const m of joinedCommentFree.matchAll(sideEffectRe)) {
    const idx = m.index ?? 0;
    const relKw = m[0].search(/\bimport\b/);
    const kwIdx = idx + (relKw >= 0 ? relKw : 0);
    if (!/^import\b/.test(joinedCodeOnly.slice(kwIdx))) continue;
    if (m[1]) {
      results.push({ spec: m[1], line: lineNumberAt(joinedCommentFree, kwIdx) });
    }
  }

  const dynRe = /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const m of joinedCommentFree.matchAll(dynRe)) {
    const kwIdx = m.index ?? 0;
    if (!/^(?:import|require)\b/.test(joinedCodeOnly.slice(kwIdx))) continue;
    if (m[1]) {
      results.push({ spec: m[1], line: lineNumberAt(joinedCommentFree, kwIdx) });
    }
  }

  return results;
}

export function checkFileContent(relPath, content, options = {}) {
  const normPath = toPosix(relPath);
  const maxProdLoc = options.maxProdLoc ?? MAX_PROD_LOC;
  const maxUiFanOut = options.maxUiFanOut ?? MAX_UI_FAN_OUT;
  const legacyCeilings = options.legacyCeilings ?? LEGACY_HOTSPOT_CEILINGS;
  const libRuntimeAllowlist = options.libRuntimeAllowlist ?? LEGACY_LIB_RUNTIME_ALLOWLIST;
  const violations = [];
  const isRust = normPath.endsWith(".rs");
  const isTs = normPath.endsWith(".ts") || normPath.endsWith(".tsx");

  if (!isRust && !isTs) {
    return violations;
  }

  if (isTs) {
    const rawLines = content.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    const { commentFreeLines, codeOnlyLines } = scanLinesPreservingStrings(rawLines, false);

    if (normPath.startsWith("components/")) {
      for (let i = 0; i < rawLines.length; i += 1) {
        const specs = extractModuleSpecifiers(commentFreeLines[i]);
        for (const spec of specs) {
          if (/^@tauri-apps\//.test(spec)) {
            violations.push({
              rule: "frontend-ipc-boundary",
              file: normPath,
              line: i + 1,
              message: `UI component imports forbidden Tauri package '${spec}' — route through src/client/`,
            });
          }
          if (
            /^(?:@\/|\.\.?\/).*src\/client\/(?:tauriClient|windowControls)(?:\.[cm]?tsx?)?$/.test(
              spec
            )
          ) {
            violations.push({
              rule: "fe-client-public-entry",
              file: normPath,
              line: i + 1,
              message: `Deep import '${spec}' bypasses '@/src/client' public entrypoint`,
            });
          }
        }
        if (/\blocalStorage\b/.test(codeOnlyLines[i])) {
          violations.push({
            rule: "ui-no-browser-side-effects",
            file: normPath,
            line: i + 1,
            message: "Direct localStorage access in UI component — use readUiStorage/writeUiStorage from lib/ui-storage.ts",
          });
        }
      }

      const internalRuntimeDeps = new Set();
      for (const { spec } of extractRuntimeModuleSpecifiers(commentFreeLines, codeOnlyLines)) {
        if (/^(?:@\/|\.\.?\/)/.test(spec)) {
          internalRuntimeDeps.add(spec);
        }
      }
      if (internalRuntimeDeps.size > maxUiFanOut) {
        violations.push({
          rule: "coupling-fan-out-budget",
          file: normPath,
          line: 1,
          message: `UI component has ${internalRuntimeDeps.size} unique internal runtime imports, exceeding budget of ${maxUiFanOut}`,
        });
      }
    }

    if (normPath.startsWith("lib/") && !libRuntimeAllowlist.has(normPath)) {
      for (const { spec, line } of extractRuntimeModuleSpecifiers(commentFreeLines, codeOnlyLines)) {
        if (/^(?:@\/|\.\.?\/).*src\/client(?:\/|$)/.test(spec)) {
          violations.push({
            rule: "fe-lib-runtime-purity",
            file: normPath,
            line,
            message: `Pure helper in lib/ has runtime import '${spec}' — use type-only imports (import type) in lib/`,
          });
        }
      }
    }

    if (normPath.startsWith("store/")) {
      for (let i = 0; i < rawLines.length; i += 1) {
        const specs = extractModuleSpecifiers(commentFreeLines[i]);
        for (const spec of specs) {
          if (/^(?:@\/|(?:\.\.\/)+)(?:components\/|src\/hooks\/|src\/main(?:\.[cm]?tsx?)?$)/.test(spec)) {
            violations.push({
              rule: "fe-store-no-upward",
              file: normPath,
              line: i + 1,
              message: `Store module imports upward from '${spec}' — move shared pure logic into lib/`,
            });
          }
        }
      }
    }

    const ceiling = legacyCeilings[normPath] ?? maxProdLoc;
    if (rawLines.length > ceiling) {
      violations.push({
        rule: "hotspot-ratchet",
        file: normPath,
        line: 1,
        message: `File has ${rawLines.length} LOC, exceeding ceiling of ${ceiling} LOC`,
      });
    }
    return violations;
  }

  // Rust checks
  const { prodLines, prodLoc } = stripRustTestSection(content);
  const fullLines = content.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const { codeOnlyLines } = scanLinesPreservingStrings(fullLines, true);

  for (let i = 0; i < prodLines.length; i += 1) {
    if (prodLines[i] === null) continue;
    const code = codeOnlyLines[i];

    if (/\.unwrap\(\s*\)/.test(code)) {
      violations.push({
        rule: "rust-no-unwrap",
        file: normPath,
        line: i + 1,
        message: "Production Rust code calls .unwrap() — propagate Result, recover poisoned mutexes, or use .expect(\"invariant\")",
      });
    }

    if (/\bunsafe\s*(?:\{|(?:async\s+)?fn\b|trait\b|impl\b)/.test(code)) {
      let hasSafety = false;
      for (let j = Math.max(0, i - 5); j < i; j += 1) {
        const prev = prodLines[j];
        if (prev !== null && /\/\/\s*SAFETY:/i.test(prev)) {
          hasSafety = true;
          break;
        }
      }
      if (!hasSafety) {
        violations.push({
          rule: "rust-audit-unsafe",
          file: normPath,
          line: i + 1,
          message: "Rust unsafe block/fn is missing an immediately preceding '// SAFETY:' comment",
        });
      }
    }
  }

  const ceiling = legacyCeilings[normPath] ?? maxProdLoc;
  if (prodLoc > ceiling) {
    violations.push({
      rule: "hotspot-ratchet",
      file: normPath,
      line: 1,
      message: `Rust file has ${prodLoc} production LOC, exceeding ceiling of ${ceiling} LOC`,
    });
  }

  return violations;
}

function collectSourceFiles(rootDir) {
  const roots = [];
  for (const rel of ["components", "store", "lib", "src", "src-tauri/src"]) {
    const abs = path.join(rootDir, rel);
    if (fs.existsSync(abs)) roots.push(abs);
  }
  const cratesDir = path.join(rootDir, "crates");
  if (fs.existsSync(cratesDir)) {
    for (const entry of fs.readdirSync(cratesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const crateSrc = path.join(cratesDir, entry.name, "src");
      if (fs.existsSync(crateSrc)) roots.push(crateSrc);
    }
  }

  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
        out.push(toPosix(path.relative(rootDir, abs)));
      }
    }
  };
  for (const r of roots) walk(r);
  out.sort();
  return out;
}

export function runArchGuardrails(rootDir, options = {}) {
  const files = collectSourceFiles(rootDir);
  const violations = [];
  for (const relPath of files) {
    const content = fs.readFileSync(path.join(rootDir, relPath), "utf8");
    violations.push(...checkFileContent(relPath, content, options));
  }
  return { checkedFiles: files.length, violations };
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isMain) {
  const result = runArchGuardrails(process.cwd());
  if (result.violations.length > 0) {
    console.error(
      `ARCH GUARDRAILS FAILED: ${result.violations.length} violation(s) across ${result.checkedFiles} files:`
    );
    for (const v of result.violations) {
      console.error(`  [${v.rule}] ${v.file}:${v.line} — ${v.message}`);
    }
    process.exit(1);
  }
  console.log(`ARCH GUARDRAILS OK: ${result.checkedFiles} files checked, 0 violations`);
}
