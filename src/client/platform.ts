export type PlatformOs = "windows" | "macos" | "linux" | "android" | "ios" | "unknown";

export type ViewportKind = "mobile" | "tablet" | "desktop";

export interface PlatformInfo {
  isMobile: boolean;
  os: PlatformOs;
}

export interface PlatformCapabilities extends PlatformInfo {
  isWeb: boolean;
  supportsWindowControls: boolean;
  supportsTray: boolean;
  supportsCustomDataDir: boolean;
  supportsScreenCapture: boolean;
  supportsReminders: boolean;
  supportsPageWidthPref: boolean;
}

let platformInfoOverride: PlatformInfo | null = null;
let webRuntimeFlag = false;

export function setWebRuntimeFlag(active: boolean): void {
  webRuntimeFlag = active;
}

export function detectMobileUserAgent(
  userAgent?: string,
  maxTouchPoints?: number
): PlatformInfo {
  const raw =
    userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  const touchPoints =
    maxTouchPoints ??
    (userAgent === undefined && typeof navigator !== "undefined"
      ? (navigator.maxTouchPoints ?? 0)
      : 0);
  const ua = raw.toLowerCase();
  if (/android/.test(ua)) {
    return { isMobile: true, os: "android" };
  }
  if (/iphone|ipad|ipod/.test(ua)) {
    return { isMobile: true, os: "ios" };
  }
  if (/macintosh|mac os x/.test(ua)) {
    if (touchPoints > 1) {
      return { isMobile: true, os: "ios" };
    }
    return { isMobile: false, os: "macos" };
  }
  if (/windows|win32|win64/.test(ua)) {
    return { isMobile: false, os: "windows" };
  }
  if (/linux/.test(ua)) {
    return { isMobile: false, os: "linux" };
  }
  return { isMobile: false, os: "unknown" };
}

export function buildPlatformCapabilities(
  info: PlatformInfo,
  inTauriRuntime: boolean
): PlatformCapabilities {
  return {
    ...info,
    isWeb: !inTauriRuntime,
    supportsWindowControls: inTauriRuntime && !info.isMobile,
    supportsTray: inTauriRuntime && !info.isMobile,
    supportsCustomDataDir: inTauriRuntime && !info.isMobile,
    supportsScreenCapture: inTauriRuntime && !info.isMobile,
    supportsReminders: inTauriRuntime,
    supportsPageWidthPref: !info.isMobile,
  };
}

export function setPlatformInfoOverride(info: PlatformInfo | null): void {
  platformInfoOverride = info;
}

export function resetPlatformInfoOverride(): void {
  platformInfoOverride = null;
}

export function getActivePlatformInfo(): PlatformInfo {
  return platformInfoOverride ?? detectMobileUserAgent();
}

export function getPlatformCapabilities(inTauriRuntime?: boolean): PlatformCapabilities {
  const info = getActivePlatformInfo();
  if (inTauriRuntime !== undefined) {
    return buildPlatformCapabilities(info, inTauriRuntime);
  }
  if (typeof window !== "undefined") {
    return buildPlatformCapabilities(info, "__TAURI_INTERNALS__" in window);
  }
  if (webRuntimeFlag) {
    return buildPlatformCapabilities(info, false);
  }
  // Headless Node SSR tests without a browser window default to non-web runtime
  // while keeping window controls & tray off until explicitly forced.
  return {
    ...info,
    isWeb: false,
    supportsWindowControls: false,
    supportsTray: false,
    supportsCustomDataDir: !info.isMobile,
    supportsScreenCapture: !info.isMobile,
    supportsReminders: true,
    supportsPageWidthPref: !info.isMobile,
  };
}

/** Tablets (>= 768px) keep the page width preference even when running on mobile OS (BL-25). */
export function canUsePageWidthPref(
  caps: PlatformCapabilities,
  viewport: ViewportKind
): boolean {
  return caps.supportsPageWidthPref || viewport !== "mobile";
}
