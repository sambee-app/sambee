interface NavigatorWithUserAgentData extends Navigator {
  userAgentData?: {
    platform?: string;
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
