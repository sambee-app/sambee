import type { CompanionDownloadPlatform } from "../types";

interface NavigatorWithUserAgentData extends Pick<Navigator, "platform" | "userAgent" | "maxTouchPoints"> {
  userAgentData?: {
    platform?: string;
    getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string; bitness?: string }>;
  };
}

const APPLE_PLATFORM_PATTERN = /^(mac|iphone|ipad|ipod|ios)/i;
const WINDOWS_PLATFORM_PATTERN = /^win/i;
const LINUX_PLATFORM_PATTERN = /^linux/i;
const MOBILE_PLATFORM_PATTERN = /android|iphone|ipad|ipod/i;

export type CompanionDesktopPlatform = "windows" | "macos" | "linux";

/**
 * Detects whether the current browser reports an Apple platform.
 * Prefers `navigator.userAgentData?.platform` and falls back to `navigator.platform`.
 */
export function detectApplePlatform(nav?: NavigatorWithUserAgentData | null): boolean {
  const targetNavigator = nav === undefined ? (typeof navigator === "undefined" ? null : (navigator as NavigatorWithUserAgentData)) : nav;
  if (!targetNavigator) {
    return false;
  }

  const platform = targetNavigator.userAgentData?.platform || targetNavigator.platform || "";
  return APPLE_PLATFORM_PATTERN.test(platform);
}

const detectedApplePlatform = detectApplePlatform();
let applePlatformOverride: boolean | null = null;

/**
 * Returns whether the user is on an Apple platform (macOS/iOS/iPadOS).
 * Evaluated once at startup unless overridden in tests.
 */
export function isApplePlatform(): boolean {
  return applePlatformOverride ?? detectedApplePlatform;
}

/**
 * Overrides Apple platform detection in tests. Pass `null` to restore startup detection.
 */
export function setApplePlatformForTesting(override: boolean | null): void {
  applePlatformOverride = override;
}

const detectedCompanionDesktopPlatform = detectCompanionDesktopPlatform();
let companionDesktopPlatformOverride: CompanionDesktopPlatform | null | undefined;

export function detectCompanionDesktopPlatform(nav?: NavigatorWithUserAgentData | null): CompanionDesktopPlatform | null {
  const targetNavigator = nav === undefined ? (typeof navigator === "undefined" ? null : (navigator as NavigatorWithUserAgentData)) : nav;
  if (!targetNavigator || MOBILE_PLATFORM_PATTERN.test(targetNavigator.userAgent ?? "")) {
    return null;
  }

  const platform = targetNavigator.userAgentData?.platform || targetNavigator.platform || "";
  if (/^macintel$/i.test(platform) && targetNavigator.maxTouchPoints > 1) return null;
  if (WINDOWS_PLATFORM_PATTERN.test(platform)) return "windows";
  if (APPLE_PLATFORM_PATTERN.test(platform)) return "macos";
  if (LINUX_PLATFORM_PATTERN.test(platform)) return "linux";
  return null;
}

export async function detectCompanionDownloadPlatform(
  nav: NavigatorWithUserAgentData | null = typeof navigator === "undefined" ? null : navigator
): Promise<CompanionDownloadPlatform | null> {
  const desktop = detectCompanionDesktopPlatform(nav);
  if (!desktop || !nav) return null;

  let architecture: "arm64" | "x64" | null = null;
  if (nav.userAgentData?.getHighEntropyValues) {
    const hints = await nav.userAgentData.getHighEntropyValues(["architecture", "bitness"]);
    if (hints.bitness === "64") {
      if (hints.architecture === "arm") architecture = "arm64";
      if (hints.architecture === "x86") architecture = "x64";
    }
  } else {
    // Chromium can report x64 in its reduced user agent even on ARM.
    const platformDetails = `${nav.platform} ${nav.userAgent}`;
    if (/\b(?:arm64|aarch64)\b/i.test(platformDetails)) architecture = "arm64";
    else if (/\b(?:x64|x86_64|amd64)\b/i.test(platformDetails)) architecture = "x64";
  }

  if (desktop === "windows" && architecture) return architecture === "arm64" ? "windows-arm64" : "windows-x64";
  if (desktop === "macos" && architecture === "arm64") return "macos-arm64";
  if (desktop === "linux" && architecture === "x64") return "linux-x64";
  return null;
}

export function getCompanionDesktopPlatform(): CompanionDesktopPlatform | null {
  return companionDesktopPlatformOverride === undefined ? detectedCompanionDesktopPlatform : companionDesktopPlatformOverride;
}

export function isCompanionDesktopPlatform(): boolean {
  return getCompanionDesktopPlatform() !== null;
}

export function isWindowsPlatform(): boolean {
  return getCompanionDesktopPlatform() === "windows";
}

/**
 * Overrides desktop platform detection in tests.
 *
 * `undefined` restores startup detection. `null` represents an unsupported
 * platform.
 */
export function setCompanionDesktopPlatformForTesting(override: CompanionDesktopPlatform | null | undefined): void {
  companionDesktopPlatformOverride = override;
}
