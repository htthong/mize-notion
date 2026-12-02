import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkFileContent,
  runArchGuardrails,
  stripRustTestSection,
} from "../scripts/check-arch-guardrails.mjs";

const ROOT_DIR = path.resolve(__dirname, "..");

describe("check-arch-guardrails", () => {
  it("enforces frontend-ipc-boundary in components/", () => {
    const bad = [
      'import { getCurrentWindow } from "@tauri-apps/api/window";',
      "export function Foo() { return getCurrentWindow(); }",
    ].join("\n");
    const badViolations = checkFileContent("components/Foo.tsx", bad);
    expect(badViolations.map((v) => v.rule)).toContain("frontend-ipc-boundary");

    const good = [
      'import { createTauriWindowActions } from "@/src/client";',
      "export function Foo() { return createTauriWindowActions(); }",
    ].join("\n");
    expect(checkFileContent("components/Foo.tsx", good)).toEqual([]);
  });

  it("enforces fe-client-public-entry in components/", () => {
    const badTauriClient = 'import { isTauriRuntime } from "@/src/client/tauriClient";\n';
    expect(checkFileContent("components/Foo.tsx", badTauriClient).map((v) => v.rule)).toContain(
      "fe-client-public-entry"
    );

    const badWindowControls =
      'import { createTauriWindowActions } from "../src/client/windowControls";\n';
    expect(checkFileContent("components/Foo.tsx", badWindowControls).map((v) => v.rule)).toContain(
      "fe-client-public-entry"
    );

    const goodPublicAndTypes = [
      'import { getMizeClient, isTauriRuntime } from "@/src/client";',
      'import type { PagePatch } from "@/src/client/MizeClient";',
    ].join("\n");
    expect(checkFileContent("components/Foo.tsx", goodPublicAndTypes)).toEqual([]);
  });

  it("enforces fe-store-no-upward in store/", () => {
    const badHooks = 'import { applyAiStreamEvent } from "@/src/hooks/useMizeChat";\n';
    expect(checkFileContent("store/useFoo.ts", badHooks).map((v) => v.rule)).toContain(
      "fe-store-no-upward"
    );

    const badComponent = 'import { Chat } from "../components/Chat";\n';
    expect(checkFileContent("store/useFoo.ts", badComponent).map((v) => v.rule)).toContain(
      "fe-store-no-upward"
    );

    const goodStore = [
      'import { applyAiStreamEvent } from "@/lib/ai/stream-events";',
      'import { getMizeClient } from "@/src/client";',
    ].join("\n");
    expect(checkFileContent("store/useFoo.ts", goodStore)).toEqual([]);
  });

  it("enforces ui-no-browser-side-effects while ignoring comments/strings", () => {
    const bad = "const v = window.localStorage.getItem('k');\n";
    expect(checkFileContent("components/Foo.tsx", bad).map((v) => v.rule)).toContain(
      "ui-no-browser-side-effects"
    );

    const good = [
      'import { readUiStorage } from "@/lib/ui-storage";',
      "// Never call window.localStorage directly here.",
      'const label = "localStorage disabled";',
      'const v = readUiStorage("k");',
    ].join("\n");
    expect(checkFileContent("components/Foo.tsx", good)).toEqual([]);
  });

  it("enforces rust-no-unwrap in production code while ignoring #[cfg(test)] and comments", () => {
    const rust = [
      "pub fn prod_ok(opt: Option<i32>) -> i32 {",
      "    // .unwrap() inside a comment is fine",
      '    let s = "foo.unwrap()";',
      '    opt.expect("must exist")',
      "}",
      "",
      "#[cfg(test)]",
      "mod tests {",
      "    #[test]",
      "    fn test_allows_unwrap() {",
      '        let v = Some("{ brace }").unwrap();',
      "        assert!(!v.is_empty());",
      "    }",
      "}",
    ].join("\n");
    const stripped = stripRustTestSection(rust);
    expect(stripped.prodLoc).toBe(6);
    expect(checkFileContent("crates/mize-domain/src/sample.rs", rust)).toEqual([]);

    const rustBad = [
      "pub fn prod_bad(opt: Option<i32>) -> i32 {",
      "    opt.unwrap()",
      "}",
    ].join("\n");
    expect(checkFileContent("crates/mize-domain/src/sample.rs", rustBad).map((v) => v.rule)).toEqual([
      "rust-no-unwrap",
    ]);
  });

  it("enforces rust-audit-unsafe requires preceding // SAFETY: comment", () => {
    const missingSafety = [
      "pub fn call_ffi() {",
      "    unsafe { do_ffi(); }",
      "}",
    ].join("\n");
    expect(
      checkFileContent("src-tauri/src/commands/sample.rs", missingSafety).map((v) => v.rule)
    ).toEqual(["rust-audit-unsafe"]);

    const withSafetyAndIdentifier = [
      "pub fn rejects_unsafe_schemes() -> bool { true }",
      "pub fn call_ffi() {",
      "    // SAFETY: buffer is NUL-terminated for the duration of the call.",
      "    unsafe {",
      "        do_ffi();",
      "    }",
      "}",
    ].join("\n");
    expect(checkFileContent("src-tauri/src/commands/sample.rs", withSafetyAndIdentifier)).toEqual([]);
  });

  it("enforces hotspot-ratchet for new files and legacy ceilings", () => {
    const tooLarge = Array.from({ length: 1001 }, (_, idx) => `export const x${idx} = ${idx};`).join(
      "\n"
    );
    expect(checkFileContent("components/NewLarge.tsx", tooLarge).map((v) => v.rule)).toContain(
      "hotspot-ratchet"
    );

    const legacyExceeded = Array.from({ length: 1290 }, (_, idx) => `// line ${idx}`).join("\n");
    expect(
      checkFileContent("components/Tree.tsx", legacyExceeded).map((v) => v.rule)
    ).toContain("hotspot-ratchet");

    const okFile = Array.from({ length: 100 }, (_, idx) => `export const ok${idx} = ${idx};`).join(
      "\n"
    );
    expect(checkFileContent("components/Small.tsx", okFile)).toEqual([]);
  });

  it("passes on the real repository with zero violations", () => {
    const result = runArchGuardrails(ROOT_DIR);
    expect(result.checkedFiles).toBeGreaterThan(100);
    expect(result.violations).toEqual([]);
  });
});
