import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyCompanionLocalization,
  getCurrentLanguage,
  getCurrentRegionalLocale,
  LOCALE_STORAGE_KEY,
  REGIONAL_LOCALE_STORAGE_KEY,
  setLocale,
  translate,
} from "../index";

describe("companion i18n", () => {
  afterEach(async () => {
    await setLocale("en");
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("switches representative companion strings when the locale changes", async () => {
    expect(translate("pairing.title")).toBe("Confirm this browser origin");
    expect(translate("pairing.eyebrow")).toBe("Approve Browser Origin");
    expect(translate("preferences.sections.pairedBrowsers")).toBe("Trusted Browser Origins");
    expect(translate("nativeEditStatus.actions.retry_sync")).toBe("Retry sync");
    expect(translate("nativeEditStatus.actions.check_publication_status")).toBe("Check publication status");
    expect(translate("nativeEditStatus.actions.resume_watching")).toBe("Resume watching");
    expect(translate("appPicker.title", { extension: "docx" })).toBe("Choose an app to open this .docx file");
    expect(translate("preferences.title")).toBe("Preferences");

    await setLocale("en-XA");

    expect(translate("pairing.title")).toBe("[Ćóńƒíŕḿ ťħíš ƀŕóŵšéŕ óŕíğíń]");
    expect(translate("pairing.eyebrow")).toBe("[Åṕṕŕóṽé Ɓŕóŵšéŕ Óŕíğíń]");
    expect(translate("preferences.sections.pairedBrowsers")).toBe("[Ťŕúšťéď Ɓŕóŵšéŕ Óŕíğíńš]");
    expect(translate("nativeEditStatus.actions.retry_sync")).toBe("[Ŕéťŕý šýńć]");
    expect(translate("nativeEditStatus.actions.check_publication_status")).toBe("[Ćħéćķ ṕúƀĺíćåťíóń šťåťúš]");
    expect(translate("nativeEditStatus.actions.resume_watching")).toBe("[Ŕéšúḿé ŵåťćħíńğ]");
    expect(translate("appPicker.title", { extension: "docx" })).toBe("[Ćħóóšé åń åṕṕ ťó óṕéń ťħíš .docx ƒíĺé]");
    expect(translate("preferences.title")).toBe("[Ṕŕéƒéŕéńćéš]");
    expect(document.documentElement.lang).toBe("en-XA");
    expect(document.documentElement.dir).toBe("ltr");
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("en-XA");
  });

  it("applies browser-synced localization and mirrors the regional locale", async () => {
    vi.spyOn(navigator, "language", "get").mockReturnValue("en-US");
    await applyCompanionLocalization({
      language: "de",
      regional_locale: "de-CH-u-nu-latn",
      updated_at: "2026-03-22T12:00:00.000Z",
      source_origin: "https://sambee.example.test",
    });

    expect(getCurrentLanguage()).toBe("de");
    expect(getCurrentRegionalLocale()).toBe("de-CH-u-nu-latn");
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("de");
    expect(window.localStorage.getItem(REGIONAL_LOCALE_STORAGE_KEY)).toBe("de-CH-u-nu-latn");
  });

  it.each([
    ["browser", "de-CH"],
    ["de", "browser"],
  ])("rejects unresolved localization (%s, %s)", async (language, regional_locale) => {
    const originalLanguage = getCurrentLanguage();
    const originalLocale = getCurrentRegionalLocale();
    await expect(
      applyCompanionLocalization({
        language,
        regional_locale,
        updated_at: "2026-11-04T00:00:00Z",
        source_origin: "https://sambee.example",
      })
    ).rejects.toThrow();
    expect(getCurrentLanguage()).toBe(originalLanguage);
    expect(getCurrentRegionalLocale()).toBe(originalLocale);
  });

  it("starts in English before a sync and uses the last applied language offline", async () => {
    vi.spyOn(navigator, "language", "get").mockReturnValue("en-XA");
    window.localStorage.clear();
    vi.resetModules();
    const fresh = await import("../index");
    expect(fresh.getCurrentLanguage()).toBe("en");
    const state = {
      language: "ja",
      regional_locale: "pt-BR",
      updated_at: "2026-11-04T00:00:00Z",
      source_origin: "https://sambee.example",
    };
    await fresh.applyCompanionLocalization(state);
    await expect(fresh.applyCompanionLocalization({ ...state, language: "zh-Hant", regional_locale: "zh-TW" })).rejects.toThrow();
    vi.resetModules();
    const offline = await import("../index");
    expect(offline.getCurrentLanguage()).toBe("ja");
    expect(offline.translate("nativeEditStatus.title")).not.toBe(translate("nativeEditStatus.title"));
    expect(offline.getCurrentRegionalLocale()).toBe("pt-BR");
  });
});
