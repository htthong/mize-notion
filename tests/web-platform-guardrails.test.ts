import { describe, expect, it } from "vitest";
import { buildPlatformCapabilities } from "../src/client/platform";
import { checkFileContent } from "../scripts/check-arch-guardrails.mjs";

describe("web platform capabilities", () => {
  it("disables desktop-only OS capabilities on desktop web browsers while keeping page-width pref", () => {
    const caps = buildPlatformCapabilities({ isMobile: false, os: "windows" }, false);
    expect(caps.isWeb).toBe(true);
    expect(caps.supportsWindowControls).toBe(false);
    expect(caps.supportsTray).toBe(false);
    expect(caps.supportsCustomDataDir).toBe(false);
    expect(caps.supportsScreenCapture).toBe(false);
    expect(caps.supportsReminders).toBe(false);
    expect(caps.supportsPageWidthPref).toBe(true);
  });

  it("keeps full desktop capabilities inside Tauri runtime", () => {
    const caps = buildPlatformCapabilities({ isMobile: false, os: "windows" }, true);
    expect(caps.isWeb).toBe(false);
    expect(caps.supportsWindowControls).toBe(true);
    expect(caps.supportsTray).toBe(true);
    expect(caps.supportsCustomDataDir).toBe(true);
    expect(caps.supportsScreenCapture).toBe(true);
    expect(caps.supportsReminders).toBe(true);
    expect(caps.supportsPageWidthPref).toBe(true);
  });

  it("keeps reminders on native mobile Tauri while disabling on mobile web", () => {
    const nativeMobile = buildPlatformCapabilities({ isMobile: true, os: "android" }, true);
    const webMobile = buildPlatformCapabilities({ isMobile: true, os: "android" }, false);
    expect(nativeMobile.isWeb).toBe(false);
    expect(nativeMobile.supportsReminders).toBe(true);
    expect(webMobile.isWeb).toBe(true);
    expect(webMobile.supportsReminders).toBe(false);
  });
});

describe("architecture guardrails for web client boundary", () => {
  it("rejects deep imports into src/client/web/* from UI components", () => {
    const violations = checkFileContent(
      "components/shell/FakeWebPanel.tsx",
      'import { createWebClient } from "@/src/client/web/webClient";\nexport const x = createWebClient;\n'
    );
    expect(violations.some((v: { rule: string }) => v.rule === "fe-client-public-entry")).toBe(true);
  });
});
