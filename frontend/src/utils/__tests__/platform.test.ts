import { afterEach, describe, expect, it } from "vitest";
import {
  detectApplePlatform,
  detectCompanionDesktopPlatform,
  detectCompanionDownloadPlatform,
  isApplePlatform,
  isCompanionDesktopPlatform,
  isWindowsPlatform,
  setApplePlatformForTesting,
  setCompanionDesktopPlatformForTesting,
} from "../platform";

describe("platform", () => {
  afterEach(() => {
    setApplePlatformForTesting(null);
    setCompanionDesktopPlatformForTesting(undefined);
  });

  it("prefers navigator.userAgentData.platform and falls back to navigator.platform", () => {
    expect(detectApplePlatform({ userAgentData: { platform: "macOS" }, platform: "Win32" } as never)).toBe(true);
    expect(detectApplePlatform({ userAgentData: { platform: "Windows" }, platform: "MacIntel" } as never)).toBe(false);
    expect(detectApplePlatform({ platform: "MacIntel" } as never)).toBe(true);
    expect(detectApplePlatform({ platform: "iPhone" } as never)).toBe(true);
    expect(detectApplePlatform({ platform: "Linux x86_64" } as never)).toBe(false);
    expect(detectApplePlatform(null)).toBe(false);
  });

  it("allows overriding Apple platform detection for tests", () => {
    setApplePlatformForTesting(true);
    expect(isApplePlatform()).toBe(true);
    setApplePlatformForTesting(false);
    expect(isApplePlatform()).toBe(false);
  });

  it("recognizes only desktop platforms where Companion ships", () => {
    expect(detectCompanionDesktopPlatform({ userAgentData: { platform: "Windows" }, platform: "", userAgent: "" } as never)).toBe(
      "windows"
    );
    expect(detectCompanionDesktopPlatform({ platform: "MacIntel", userAgent: "Macintosh" } as never)).toBe("macos");
    expect(detectCompanionDesktopPlatform({ platform: "Linux x86_64", userAgent: "Linux" } as never)).toBe("linux");
    expect(
      detectCompanionDesktopPlatform({
        userAgentData: { platform: "Android" },
        platform: "Linux armv8l",
        userAgent: "Mozilla/5.0 Android",
      } as never)
    ).toBeNull();
    expect(
      detectCompanionDesktopPlatform({
        platform: "MacIntel",
        maxTouchPoints: 5,
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)",
      } as never)
    ).toBeNull();
  });

  it("supports deterministic Companion platform overrides", () => {
    setCompanionDesktopPlatformForTesting("windows");
    expect(isCompanionDesktopPlatform()).toBe(true);
    expect(isWindowsPlatform()).toBe(true);
    setCompanionDesktopPlatformForTesting("macos");
    expect(isWindowsPlatform()).toBe(false);
    setCompanionDesktopPlatformForTesting(null);
    expect(isCompanionDesktopPlatform()).toBe(false);
  });

  it("uses Windows ARM64 client hints instead of the reduced x64 user agent", async () => {
    const browser = {
      platform: "Win32",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      maxTouchPoints: 0,
      userAgentData: {
        platform: "Windows",
        getHighEntropyValues: async () => ({ architecture: "arm", bitness: "64" }),
      },
    };
    await expect(detectCompanionDownloadPlatform(browser)).resolves.toBe("windows-arm64");
    await expect(
      detectCompanionDownloadPlatform({
        ...browser,
        userAgentData: { ...browser.userAgentData, getHighEntropyValues: async () => ({}) },
      })
    ).resolves.toBeNull();
  });

  it("matches an explicit legacy x64 user agent without guessing when architecture is missing", async () => {
    const browser = { platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", maxTouchPoints: 0 };
    await expect(detectCompanionDownloadPlatform(browser)).resolves.toBe("windows-x64");
    await expect(detectCompanionDownloadPlatform({ ...browser, userAgent: "Mozilla/5.0 (Windows NT 10.0)" })).resolves.toBeNull();
  });
});
