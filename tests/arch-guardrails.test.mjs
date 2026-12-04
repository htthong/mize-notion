import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LEGACY_HOTSPOT_CEILINGS,
  checkFileContent,
  findStoreImportCycles,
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

    const badPlatform = 'import { getPlatformCapabilities } from "@/src/client/platform";\n';
    expect(checkFileContent("components/Foo.tsx", badPlatform).map((v) => v.rule)).toContain(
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

  it("enforces ui-no-direct-platform-sniff in components/ while allowing navigator.clipboard", () => {
    const dotSniff = "const isAndroid = /Android/i.test(navigator.userAgent);\n";
    expect(checkFileContent("components/Foo.tsx", dotSniff).map((v) => v.rule)).toEqual([
      "ui-no-direct-platform-sniff",
    ]);

    const bracketSniff = 'const plat = navigator["platform"];\n';
    expect(checkFileContent("components/Foo.tsx", bracketSniff).map((v) => v.rule)).toEqual([
      "ui-no-direct-platform-sniff",
    ]);

    const allowedCode = [
      "// Never inspect navigator.userAgent directly here.",
      'const hint = "navigator.platform";',
      "await navigator.clipboard?.writeText('id');",
    ].join("\n");
    expect(checkFileContent("components/Foo.tsx", allowedCode)).toEqual([]);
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

  it("keeps LEGACY_HOTSPOT_CEILINGS empty and enforces fan-out & lib purity", () => {
    expect(LEGACY_HOTSPOT_CEILINGS).toEqual({});

    const sixteenImports = [
      ...Array.from({ length: 16 }, (_, idx) => `import { fn${idx} } from "@/lib/mod${idx}";`),
      'import type { OnlyType } from "@/lib/onlyType";',
      'import { externalOnly } from "lucide-react";',
      "export function HeavyComponent() { return null; }",
    ].join("\n");
    expect(checkFileContent("components/Heavy.tsx", sixteenImports).map((v) => v.rule)).toContain(
      "coupling-fan-out-budget"
    );

    const fifteenWithDuplicatesAndTypes = [
      ...Array.from({ length: 15 }, (_, idx) => `import { fn${idx} } from "@/lib/mod${idx}";`),
      'import { extra } from "@/lib/mod0";',
      'import type { TypeA } from "@/lib/typeA";',
      "import {\n  type TypeB,\n  type TypeC,\n} from \"@/lib/typeB\";",
      'import { Sparkles } from "lucide-react";',
      "export function CleanComponent() { return null; }",
    ].join("\n");
    expect(checkFileContent("components/Clean.tsx", fifteenWithDuplicatesAndTypes)).toEqual([]);

    const badLibRuntime = [
      'import { getMizeClient } from "@/src/client";',
      "export function callClient() { return getMizeClient(); }",
    ].join("\n");
    expect(checkFileContent("lib/sample.ts", badLibRuntime).map((v) => v.rule)).toEqual([
      "fe-lib-runtime-purity",
    ]);

    const goodLibTypesOnly = [
      'import type { PageMeta } from "@/src/client";',
      "import {\n  type ChatUiMessage,\n  type TaskItem,\n} from \"@/src/client/MizeClient\";",
      "export function pureHelper(p: PageMeta) { return p; }",
    ].join("\n");
    expect(checkFileContent("lib/sample.ts", goodLibTypesOnly)).toEqual([]);

    expect(checkFileContent("lib/ai/chat-history.ts", badLibRuntime)).toEqual([]);

    const crossStatement = [
      "export type { LocalOnly };",
      'import { getMizeClient } from "@/src/client";',
      "export const x = getMizeClient();",
    ].join("\n");
    expect(checkFileContent("lib/cross.ts", crossStatement).map((v) => v.rule)).toEqual([
      "fe-lib-runtime-purity",
    ]);

    const starReexport = 'export * from "@/src/client";\n';
    expect(checkFileContent("lib/star.ts", starReexport).map((v) => v.rule)).toEqual([
      "fe-lib-runtime-purity",
    ]);

    const typeDollar = [
      'import { type$foo } from "@/src/client";',
      "export const v = type$foo;",
    ].join("\n");
    expect(checkFileContent("lib/dollar.ts", typeDollar).map((v) => v.rule)).toEqual([
      "fe-lib-runtime-purity",
    ]);
  });

  it("handles inline #[cfg(test)], escaped char quotes, multiline boundaries, and store cycles", () => {
    const inlineCfgTest = [
      "#[cfg(test)] mod tests { fn helper() { let _ = Some(1).unwrap(); } }",
      "pub fn prod_after_inline_cfg(opt: Option<i32>) -> i32 {",
      "    opt.unwrap()",
      "}",
    ].join("\n");
    expect(
      checkFileContent("crates/mize-domain/src/inline.rs", inlineCfgTest).map((v) => v.rule)
    ).toEqual(["rust-no-unwrap"]);

    const singleLineCfgStart = [
      "#[cfg(test)] mod tests {",
      "    fn t() { let _ = Some(1).unwrap(); }",
      "}",
      "pub fn ok_after() -> i32 { 42 }",
    ].join("\n");
    expect(checkFileContent("crates/mize-domain/src/ok.rs", singleLineCfgStart)).toEqual([]);

    const escapedQuoteChar = [
      "pub fn quote_char() -> char {",
      "    let _q = '\\'';",
      "    'x'",
      "}",
      "pub fn bad(opt: Option<i32>) -> i32 { opt.unwrap() }",
    ].join("\n");
    expect(
      checkFileContent("crates/mize-domain/src/quote.rs", escapedQuoteChar).map((v) => v.rule)
    ).toEqual(["rust-no-unwrap"]);

    const multilineTauri = 'import { invoke } from\n  "@tauri-apps/api/core";\n';
    expect(
      checkFileContent("components/Multi.tsx", multilineTauri).map((v) => v.rule)
    ).toContain("frontend-ipc-boundary");

    const dotRelativeStoreUpward = 'import { Chat } from\n  "./../components/Chat";\n';
    expect(
      checkFileContent("store/useSub.ts", dotRelativeStoreUpward).map((v) => v.rule)
    ).toEqual(["fe-store-no-upward"]);

    const optionalAndMultilineSniff = [
      "const a = typeof navigator !== 'undefined' ? navigator?.userAgent : '';",
      "const b = navigator?.[",
      '  "platform"',
      "];",
      "const c = navigator",
      "  ?.userAgentData;",
    ].join("\n");
    expect(
      checkFileContent("components/Sniff.tsx", optionalAndMultilineSniff).map((v) => v.rule)
    ).toEqual([
      "ui-no-direct-platform-sniff",
      "ui-no-direct-platform-sniff",
      "ui-no-direct-platform-sniff",
    ]);

    const queryAndTemplateDynamic = [
      'import { tauriClient } from "@/src/client/tauriClient?raw";',
      "export async function load() { return import(`@tauri-apps/api/core`); }",
    ].join("\n");
    expect(
      checkFileContent("components/Dyn.tsx", queryAndTemplateDynamic).map((v) => v.rule)
    ).toEqual(["fe-client-public-entry", "frontend-ipc-boundary"]);

    expect(
      findStoreImportCycles({
        "store/a.ts": 'import { b } from "./b"; export const a = b;',
        "store/b.ts": 'import { a } from "./a"; export const b = a;',
      }).map((v) => v.rule)
    ).toEqual(["no-store-import-cycles"]);
  });

  it("passes on the real repository with zero violations", () => {
    const result = runArchGuardrails(ROOT_DIR);
    expect(result.checkedFiles).toBeGreaterThan(100);
    expect(result.violations).toEqual([]);
  });
});
