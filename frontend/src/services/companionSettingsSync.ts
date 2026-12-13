import { useSyncExternalStore } from "react";
import { getBrowserLanguage, getBrowserRegionalLocale, translate } from "../i18n";
import { isApiError } from "../types";
import {
  COMPANION_SETTINGS_SECTIONS,
  COMPANION_SETTINGS_VERSION,
  type CompanionSettingsMetadata,
  type CompanionSettingsSection,
  type CompanionSettingsStatus,
} from "../types/companionSettings";
import { getApiErrorMessage } from "../utils/apiErrors";
import api from "./api";
import { isAuthRequired } from "./authConfig";
import { authSession } from "./authSession";
import { subscribeBackendRecoveryConfirmed } from "./backendRecoveryEvents";
import companionService, { isCompanionAuthSignatureMismatch, isCompanionPairingMissing } from "./companion";
import { companionSession } from "./companionSession";
import { COMPANION_SETTINGS_CHANGED_EVENT } from "./companionSettingsEvents";

const CHECK_INTERVAL_MS = 30_000;
const RETRY_DELAYS_MS = [1_000, 3_000, 10_000];
const SETTINGS_LOCK = "sambee-companion-settings";
const LEGACY_DIRECTORY_POLICY_ERRORS = new Set([
  "Directory settings are invalid. Correct server policy and retry.",
  "Backend policy contains unsupported resource values.",
]);
const LEGACY_LOCALIZATION_ERROR = "Localization settings are invalid. Correct the server preferences and retry.";
export type SettingsSyncPhase =
  | "defaults_active"
  | "synchronized"
  | "synchronizing"
  | "update_required"
  | "authority_conflict"
  | "pairing_required"
  | "delivery_failed";
export interface SettingsSyncSnapshot {
  phase: SettingsSyncPhase;
  status: CompanionSettingsStatus | null;
  message: string | null;
  sections: Partial<Record<CompanionSettingsSection, SettingsSyncPhase>>;
}

export function changedSettingsSections(
  metadata: CompanionSettingsMetadata,
  status: CompanionSettingsStatus,
  switchUser: boolean
): CompanionSettingsSection[] {
  return COMPANION_SETTINGS_SECTIONS.filter((name) => {
    const desired = metadata[name];
    if (!desired) return false;
    if (name === "filesystem_search" && !supportsFilesystemSearch(metadata, status)) return false;
    if (name === "native_edit" && !supportsNativeEdit(metadata, status)) return false;
    const current = status.sections[name];
    if ((name === "theme" || name === "localization") && !switchUser) {
      const applied = [status.sections.theme, status.sections.localization].find(
        (section) => section?.origin === window.location.origin && section.backend_identity === metadata.backend_identity
      );
      if (applied?.user_scope && applied.user_scope !== desired.user_scope) return false;
    }
    return (
      current?.result !== "synchronized" ||
      current.backend_identity !== metadata.backend_identity ||
      current.origin !== window.location.origin ||
      current.version !== desired.version ||
      current.marker !== desired.marker ||
      current.user_scope !== desired.user_scope
    );
  });
}

function supportsFilesystemSearch(metadata: CompanionSettingsMetadata, status: CompanionSettingsStatus): boolean {
  return Boolean(metadata.filesystem_search && status.results && Object.hasOwn(status.results, "filesystem_search"));
}

function supportsNativeEdit(metadata: CompanionSettingsMetadata, status: CompanionSettingsStatus): boolean {
  return Boolean(metadata.native_edit && status.results && Object.hasOwn(status.results, "native_edit"));
}

interface OptionalSectionSupport {
  searchSupported: boolean;
  nativeEditSupported: boolean;
}

function statusSections(status: CompanionSettingsStatus, support: OptionalSectionSupport): SettingsSyncSnapshot["sections"] {
  return Object.fromEntries(
    COMPANION_SETTINGS_SECTIONS.map((name) => [
      name,
      (name === "filesystem_search" && !support.searchSupported) || (name === "native_edit" && !support.nativeEditSupported)
        ? "update_required"
        : (status.results?.[name] ?? status.sections[name]?.result ?? "defaults_active"),
    ])
  ) as SettingsSyncSnapshot["sections"];
}

class CompanionSettingsSynchronizer {
  private snapshot: SettingsSyncSnapshot = { phase: "defaults_active", status: null, message: null, sections: {} };
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private controller: AbortController | null = null;
  private running = false;
  private pending = false;
  private switchUser = false;
  private retries = 0;
  private blocked = false;
  private generation = 0;
  private cleanup: (() => void)[] = [];

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getSnapshot = (): SettingsSyncSnapshot => this.snapshot;

  start(): () => void {
    if (this.running) return () => undefined;
    this.running = true;
    this.blocked = false;
    this.retries = 0;
    const preferences = (event: Event) => this.request((event as CustomEvent<{ switchUser?: boolean }>).detail?.switchUser === true, true);
    const visible = () => {
      if (document.visibilityState === "visible") this.request();
      else this.cancel({ preserveUserSwitch: true });
    };
    const reconnect = () => this.request();
    window.addEventListener(COMPANION_SETTINGS_CHANGED_EVENT, preferences);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", reconnect);
    window.addEventListener("languagechange", reconnect);
    this.cleanup = [
      () => window.removeEventListener(COMPANION_SETTINGS_CHANGED_EVENT, preferences),
      () => document.removeEventListener("visibilitychange", visible),
      () => window.removeEventListener("online", reconnect),
      () => window.removeEventListener("languagechange", reconnect),
      companionSession.subscribe(() => {
        if (companionSession.hasSecret()) this.request();
        else {
          this.cancel();
          this.publish({ phase: "defaults_active", status: null, message: null, sections: {} });
        }
      }),
      authSession.subscribeToIdentity(() => {
        this.cancel();
        this.blocked = false;
        if (authSession.hasUsableAccessToken()) this.request();
      }),
      authSession.subscribeToClear(() => this.cancel()),
      authSession.subscribeToBootstrap(() => this.request()),
      subscribeBackendRecoveryConfirmed(() => this.request()),
    ];
    this.request();
    return () => this.stop();
  }

  stop(): void {
    this.running = false;
    this.cancel();
    for (const dispose of this.cleanup) dispose();
    this.cleanup = [];
  }

  request = (switchUser = false, explicit = false): void => {
    if (!this.running) return;
    if (explicit) {
      this.blocked = false;
      this.retries = 0;
    }
    if (switchUser) {
      this.generation += 1;
      this.controller?.abort();
    }
    this.switchUser ||= switchUser;
    this.pending = true;
    if (!this.controller) void this.run();
  };

  private cancel({ preserveUserSwitch = false }: { preserveUserSwitch?: boolean } = {}): void {
    this.generation += 1;
    this.controller?.abort();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending = false;
    if (!preserveUserSwitch) this.switchUser = false;
    this.retries = 0;
  }

  private publishStatus(status: CompanionSettingsStatus, support: OptionalSectionSupport): void {
    const sections = statusSections(status, support);
    const results = Object.values(sections);
    this.publish({
      phase:
        status.status === "delivery_failed" || results.includes("delivery_failed")
          ? "delivery_failed"
          : results.includes("update_required")
            ? "update_required"
            : results.every((result) => result === "defaults_active")
              ? "defaults_active"
              : "synchronized",
      status,
      message:
        status.message ??
        (!support.searchSupported
          ? translate("settings.companionSync.searchUpdateRequired")
          : !support.nativeEditSupported
            ? translate("settings.companionSync.nativeEditUpdateRequired")
            : null),
      sections,
    });
  }

  private publish(snapshot: SettingsSyncSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }

  private schedule(delay: number): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.running && !this.blocked && document.visibilityState === "visible") {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.request();
      }, delay);
    }
  }

  private async run(): Promise<void> {
    if (!this.running || this.blocked || this.controller || !companionSession.hasSecret() || document.visibilityState !== "visible") return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const controller = new AbortController();
    this.controller = controller;
    const generation = this.generation;
    const switchUser = this.switchUser;
    this.pending = false;
    let delay = CHECK_INTERVAL_MS;
    try {
      if (!authSession.hasUsableAccessToken() && (await isAuthRequired())) {
        controller.abort();
        return;
      }
      const check = () => !controller.signal.aborted && generation === this.generation && this.running;
      if (!check()) return;
      const synchronize = async () => {
        if (!check()) return;
        const companionOptions = { signal: controller.signal };
        const backendOptions = {
          ...companionOptions,
          params: {
            browser_language: getBrowserLanguage(),
            browser_regional_locale: getBrowserRegionalLocale(),
            include_filesystem_search: true,
            include_native_edit: true,
          },
        };
        const [metadata, status] = await Promise.all([
          api.getCompanionSettingsMetadata(backendOptions),
          companionService.getSettingsStatus(companionOptions),
        ]);
        if (!check()) return;
        if (
          metadata.version !== COMPANION_SETTINGS_VERSION ||
          status.version !== COMPANION_SETTINGS_VERSION ||
          COMPANION_SETTINGS_SECTIONS.some(
            (name) =>
              (name !== "filesystem_search" && name !== "native_edit" && !metadata[name]) ||
              (metadata[name] !== undefined && metadata[name]?.version !== COMPANION_SETTINGS_VERSION)
          )
        ) {
          this.blocked = true;
          this.publish({ phase: "update_required", status, message: null, sections: {} });
          return;
        }
        if (status.authoritative_origin !== window.location.origin || status.status === "authority_conflict") {
          this.publish({ phase: "authority_conflict", status, message: null, sections: {} });
          return;
        }
        const support: OptionalSectionSupport = {
          searchSupported: supportsFilesystemSearch(metadata, status),
          nativeEditSupported: supportsNativeEdit(metadata, status),
        };
        const sections = changedSettingsSections(metadata, status, switchUser);
        if (!sections.length) {
          this.retries = 0;
          this.switchUser = false;
          this.publishStatus(status, support);
          return;
        }
        this.publish({
          phase: "synchronizing",
          status,
          message: null,
          sections: {
            ...statusSections(status, support),
            ...Object.fromEntries(sections.map((name) => [name, "synchronizing"])),
          },
        });
        const challenge = await companionService.requestSettingsChallenge(companionOptions);
        if (!check()) return;
        if (!challenge.challenge || challenge.authoritative_origin !== window.location.origin)
          throw new Error("Settings authority changed. Refresh settings status.");
        const grant = await api.issueCompanionSettingsGrant(
          {
            version: COMPANION_SETTINGS_VERSION,
            companion_id: challenge.companion_id,
            challenge: challenge.challenge,
            origin: window.location.origin,
            sections,
            switch_user: switchUser,
          },
          backendOptions
        );
        if (!check()) return;
        const applied = await companionService.redeemSettingsGrant(grant.grant, companionOptions);
        if (!check()) return;
        if (
          applied.authoritative_origin !== window.location.origin ||
          applied.authority_generation !== challenge.authority_generation ||
          sections.some((name) => {
            const result = applied.sections[name];
            const desired = grant[name];
            return (
              !desired ||
              result?.result !== "synchronized" ||
              result.marker !== desired.marker ||
              result.user_scope !== desired.user_scope ||
              result.backend_identity !== grant.backend_identity
            );
          })
        )
          throw new Error("Settings delivery was not confirmed. Refresh settings status and retry.");
        this.retries = 0;
        this.switchUser = false;
        this.publishStatus(applied, support);
      };
      if (navigator.locks) {
        await navigator.locks.request(SETTINGS_LOCK, { signal: controller.signal }, synchronize);
      } else {
        await synchronize();
      }
    } catch (error) {
      if (controller.signal.aborted || generation !== this.generation || !this.running) return;
      const status = isApiError(error) ? error.response?.status : undefined;
      const code = isApiError(error) ? error.response?.data?.code : undefined;
      const errorMessage = getApiErrorMessage(error, translate("settings.companionSync.delivery_failed"));
      const needsLanguageUpdate =
        code === "companion_locale_update_required" ||
        (this.snapshot.sections.localization === "synchronizing" && errorMessage === LEGACY_LOCALIZATION_ERROR);
      const phase =
        status === 404 ||
        status === 426 ||
        code === "settings_update_required" ||
        code === "companion_browser_update_required" ||
        needsLanguageUpdate
          ? "update_required"
          : code === "settings_authority_conflict"
            ? "authority_conflict"
            : isCompanionAuthSignatureMismatch(error) || isCompanionPairingMissing(error)
              ? "pairing_required"
              : "delivery_failed";
      this.blocked = phase === "update_required" || phase === "pairing_required";
      this.publish({
        ...this.snapshot,
        phase,
        message:
          phase === "pairing_required"
            ? null
            : needsLanguageUpdate
              ? translate("settings.companionSync.languageUpdateRequired")
              : LEGACY_DIRECTORY_POLICY_ERRORS.has(errorMessage)
                ? translate("settings.companionSync.directoryPolicyUpdateRequired")
                : errorMessage,
        sections: Object.fromEntries(
          Object.entries(this.snapshot.sections).map(([name, value]) => [name, value === "synchronizing" ? phase : value])
        ),
      });
      delay = phase === "authority_conflict" ? CHECK_INTERVAL_MS : (RETRY_DELAYS_MS[this.retries++] ?? CHECK_INTERVAL_MS);
    } finally {
      if (this.controller === controller) this.controller = null;
      if (this.pending && this.running) void this.run();
      else if (!controller.signal.aborted) this.schedule(delay);
    }
  }
}

export const companionSettingsSync = new CompanionSettingsSynchronizer();
export function useCompanionSettingsSync(): SettingsSyncSnapshot {
  return useSyncExternalStore(companionSettingsSync.subscribe, companionSettingsSync.getSnapshot);
}
