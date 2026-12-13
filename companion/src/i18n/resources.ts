import native from "./native.en.json" with { type: "json" };

type TranslationTree = {
  [key: string]: string | TranslationTree;
};

export const EN_TRANSLATIONS = {
  native,
  app: {
    title: "Sambee Companion",
    idleMessage: "Running in the system tray. Automatic native-edit status is available from the tray.",
  },
  common: {
    actions: {
      cancel: "Cancel",
      close: "Close",
      open: "Open",
    },
  },
  pairing: {
    idleMessage: "Waiting for a pairing request.",
    eyebrow: "Approve Browser Origin",
    title: "Confirm this browser origin",
    closeTitle: "Close",
    body: "This server will access local drives and manage Companion theme, localization, and directory-search policy. Pairing replaces the current settings authority.",
    labels: {
      requestingOrigin: "Requesting origin",
      verificationCode: "Verification code",
    },
    hint: "Approve only if the same code is visible in the Sambee pairing dialog.",
    actions: {
      reject: "Reject",
      codesMatch: "Codes Match",
      close: "Close now",
    },
    approved: {
      title: "Approval sent",
      body: "The codes matched for {{origin}}.",
      hint: "Waiting for Sambee to finish storing trust for this origin.",
    },
    success: {
      title: "Origin approved",
      body: "This server can access local drives and is now the Companion settings authority.",
      hint: "This window will close automatically in a moment.",
    },
  },

  appPicker: {
    title: "Choose an app to open this .{{extension}} file",
    loading: "Loading available applications…",
    browseDialogTitle: "Browse for application",
    empty: "No registered applications found for .{{extension}} files.",
    sectionDefault: "Default",
    sectionSuggested: "Suggested apps",
    sectionMoreOptions: "More options",
    defaultBadge: "(default)",
    alwaysUse: "Always use this app for .{{extension}} files",
    browseButton: "Browse for another app…",
    chooseAnotherApp: "Choose another app",
    iconAlt: "{{appName}} icon",
  },
  nativeEditStatus: {
    title: "Companion status",
    subtitle: "Automatic SMB edits and retained local copies",
    loading: "Loading Companion status…",
    runtimeUnavailable: "Automatic native-edit status is unavailable. Local Drives and native app selection remain available.",
    windowsOnly: "Automatic SMB native editing requires Windows. Local-drive editing remains available.",
    summary: "Companion reads durable runtime state; a browser is not required.",
    legacyRecoverySummary: "Export or discard the legacy items below to clear this notice. No active sync sessions need attention.",
    noActionsNeeded: "No recovery action is currently required for these retained copies.",
    overall: {
      needs_attention: "Sync needs attention",
      legacy_recovery_needs_attention: "Legacy edit recovery needs attention",
      syncing: "Syncing",
      waiting: "Waiting to sync",
      watching: "Watching local copy",
      ready: "Ready",
    },
    sessions: {
      title: "Retained copies",
      empty: "No automatic native-edit copies are retained.",
    },
    sessionStates: {
      watching: "Watching",
      waiting_to_sync: "Waiting to sync",
      syncing: "Syncing",
      sync_complete: "Sync complete",
      needs_attention: "Needs attention",
      not_watching: "Not watching",
      removed: "Removed",
    },
    session: {
      localName: "Local name: {{name}}. Companion adjusted this name for the operating system.",
      changedAt: "State changed {{time}}",
      storage: "{{size}} retained; {{reclaimable}} can be reclaimed safely.",
    },
    attention: {
      working_file_missing:
        "The retained working file is missing. Companion kept the durable edit state and did not start another download.",
      working_file_unreadable:
        "Companion cannot read the retained working file. Keep the copy available and check local storage permissions.",
      snapshot_missing: "A protected snapshot is missing. Companion kept the working copy and paused unsafe sync.",
      local_journal_recovery_required:
        "Sync is paused because Companion could not recover this local edit. Check local storage access and restart Companion.",
      authorization_recovery_required:
        "Companion paused sync because saved authorization needs renewal. Resume the same editing session from Sambee.",
      write_access_revoked:
        "Write access to the SMB file was revoked. Retry cannot restore access; contact your administrator and download the retained edited copy if needed.",
      destination_revision_changed:
        "The SMB connection now points to a different destination. The old edit remains local and can be exported.",
      content_conflict:
        "The SMB file changed after the last verified version. The local edit was kept and the SMB original was not overwritten.",
      remote_state_unverified: "Companion cannot currently verify the SMB version. It will retry, or you can export the retained copy.",
      storage_budget_unavailable: "The working-copy storage budget is exhausted. Existing copies can still sync.",
      storage_budget_invalid:
        "The Companion native-edit storage budget is invalid. Sync native editing settings from Sambee or restart Companion.",
      storage_free_space_unavailable: "Free disk space is too low for a new protected copy or snapshot. Existing unresolved data was kept.",
    },
    localSafety: {
      verified_safe: "The retained local copy is verified against the confirmed version.",
      unverified: "The copy is retained, but Companion cannot yet verify it as safe to remove.",
      unavailable: "Companion cannot verify the local copy. Do not remove it.",
    },
    appUse: {
      checking: "Checking for apps using this copy…",
      inUse: "In use by {{names}}",
      none: "No app detected",
      unavailable: "App check unavailable",
    },
    storage: {
      title: "Retained local storage",
      usage: "{{used}} used of {{budget}}",
      breakdown: "Sibling files: {{siblings}} · Reclaimable: {{reclaimable}}",
      additionalRetainedTitle: "Additional retained local copies ({{count}})",
      unavailable: "Unavailable",
      bytes: "{{value}} B",
      kib: "{{value}} KiB",
      mib: "{{value}} MiB",
      gib: "{{value}} GiB",
      removed: "Removed {{name}}.",
      kept: "Kept {{name}}: {{reason}}.",
      reasons: {
        watching: "the copy is still watching",
        working_file_missing: "the working file is missing",
        digest_mismatch: "the file changed after confirmation",
        app_in_use: "an application is using it",
        check_inconclusive: "the safety check was inconclusive",
        pending_capture: "a capture is pending",
        pending_snapshot: "an unresolved snapshot remains",
        uncertain_publication: "the SMB result is uncertain",
        local_only_pause: "the copy is explicitly local-only",
        needs_attention: "recovery is required",
        no_confirmed_baseline: "there is no confirmed baseline",
        already_removed: "it was already removed",
        unknown: "the copy is not safe to remove",
      },
    },
    migrations: {
      title: "Legacy edit recovery",
      description:
        "A previous manual edit was imported without uploading or opening the old Done Editing window. Export it for safety, or explicitly discard it.",
      discard: "Discard legacy copy",
    },
    recovery: {
      title: "Local recovery attention",
      description:
        "Companion found {{count}} local recovery issue(s) at startup (such as a corrupt journal, an unverified capture, or a storage access error). Check Companion logs and follow the manual local-recovery procedure in the Sambee Companion Support Reference.",
    },
    actions: {
      stop_watching: "Stop watching",
      resume_watching: "Resume watching",
      retry_sync: "Retry sync",
      check_publication_status: "Check publication status",
      download_edited_copy: "Download edited copy",
      save_as_copy: "Save as copy",
      discard_local_edits: "Discard local edits",
      keep_local_copy_only: "Keep local copy only",
      resume_editing_session: "Resume editing session",
      remove_local_copy: "Remove local copy",
      remove_stopped_local_copies: "Remove stopped local copies",
      refresh: "Refresh",
      refreshing: "Refreshing…",
      working: "Working…",
    },
    messages: {
      copyChanged: "The local copy changed. Refresh Companion status and review the current copy before continuing.",
      waitingForApp: "Saved locally · waiting for the app. Sync retries automatically; closing the document can help.",
      uncertainPublication: "The SMB publication result is unknown. Companion can check its receipt without sending another upload.",
      localOnly: "This copy remains local-only. Later saves are not uploaded automatically.",
      exportFinished: "Export completed for {{name}}.",
      conflictCopyCreated: "Saved conflict copy to {{path}}.",
      actionCompleted: "Companion accepted the request. The current runtime state was refreshed.",
    },
    errors: {
      actionFailed: "Companion could not complete this action. Refresh status and try again.",
      unavailable: "Status unavailable",
    },
    confirm: {
      title: "Confirm Companion action",
      body: "This action changes recovery for the retained local copy. Close the affected document first when removal or discard is requested.",
      closeDocumentsFirst: "Close any affected documents in their desktop apps before continuing.",
      localVersionToDiscard: "Local version to discard: {{name}}",
      estimatedReclaimed: "Estimated reclaimed space: {{size}}",
      discardWithoutCopyAck: "I saved my local edit elsewhere or agree to discard it.",
      continue: "Continue",
    },
  },
  preferences: {
    loading: "Loading preferences…",
    title: "Preferences",
    sections: {
      pairedBrowsers: "Trusted Browser Origins",
      localization: "Localization",
      automaticStorage: "Native Editing",
      startup: "Startup",
      updates: "Updates",
      notifications: "Notifications",
    },
    pairedBrowsersHint:
      "These trusted browser origins can access local drives through this companion. Removing one forces that origin to request approval again.",
    pairedBrowsersEmpty: "No browser origins are currently trusted by this companion.",
    settingsSource: {
      label: "Settings source",
      none: "No server",
      managesSettings: "Manages settings",
    },
    directoryPolicy: {
      title: "Managed Settings",
      loading: "Directory policy status is loading.",
      unavailable: "Directory policy is unavailable. Wait briefly and refresh its status, or restart the companion.",
      active: "The paired server manages Companion settings. Pair another server to change authority.",
      defaults:
        "No settings authority is selected. Defaults or the last valid settings remain active. Pair the intended server to select it.",
      owner: "Settings Authority",
      revision: "Effective Revision",
      refresh: "Refresh Policy Status",
    },
    localizationStatusHint: "Shows the last localization synchronized from a trusted Sambee browser origin.",
    localizationStatus: {
      syncedBadge: "Synced from browser",
      waitingBadge: "Waiting",
      failedBadge: "Failed",
      noneBadge: "None",
      languageLabel: "Language",
      regionalLocaleLabel: "Regional locale",
      updatedAtLabel: "Last updated",
      appliedFromLabel: "Applied from",
      empty: "No browser localization has been synchronized yet.",
    },
    unpairTitle: "Remove trusted origin",
    unpairButton: "Remove",
    storageBudget: {
      hint: "Managed by your Sambee administrator in Settings > Administration > Native Editing.",
      storageLabel: "Storage usage",
      cleanupLabel: "Automatic cleanup",
      status: "{{used}} GiB used of {{budget}} GiB",
      usedOnly: "{{used}} GiB used",
      cleanupEnabled: "Enabled ({{hours}} hours inactivity)",
      cleanupDisabled: "Disabled by server policy",
      cleanupWaiting: "Disabled until synced from server",
      unavailable: "Native editing storage status is unavailable. Restart Companion and try again.",
      openStatus: "Open Companion status",
    },
    startupLabel: "Start Sambee Companion when I sign in",
    startupHint: "Recommended for Local Drives. Browser access to local drives only works while the companion is running.",
    updateChannelLabel: "Update channel",
    updateChannelHint: "Controls which promoted feed this companion uses for automatic updates.",
    updateChannels: {
      stable: "Stable",
      beta: "Beta",
      test: "Test",
    },
    preReleaseWarning: "{{channel}} builds may contain unfinished features or regressions.",
    confirmUpdateChannel: {
      title: "Switch update channel?",
      body: "Switching from Stable to {{channel}} may install preview builds that are less tested.",
      confirm: "Switch channel",
    },
    updateActions: {
      checkNow: "Check for updates",
      checking: "Checking…",
      install: "Install update",
      installing: "Installing…",
    },
    updateStatus: {
      statusLabel: "Update status",
      lastChecked: "Last checked: {{time}}",
      currentVersionLabel: "Current version",
      latestVersionLabel: "Available version",
      publishedAtLabel: "Published",
      errorLabel: "Details",
      upToDate: "You are up to date on the {{channel}} channel.",
      updateAvailable: "Update {{version}} is available on the {{channel}} channel.",
      installing: "Installing update {{version}} from the {{channel}} channel.",
      installed: "Update {{version}} has been installed. Restart the app if it does not relaunch automatically.",
      checkFailed: "Could not check for updates on the {{channel}} channel.",
      unknownVersion: "Unknown",
      unknownError: "Unknown error",
    },
    notificationsLabel: "Show desktop notifications",
    notificationsHint: "Display system notifications for edit events such as upload success or failure.",
    savedIndicator: "Saved ✓",
    confirmUnpair: {
      title: "Remove trusted origin?",
      body: "{{origin}} will lose access to local drives until it requests approval from this companion again.",
      unpairing: "Removing…",
    },
  },
} satisfies TranslationTree;

const PSEUDO_MAP: Record<string, string> = {
  A: "Å",
  B: "Ɓ",
  C: "Ć",
  D: "Ď",
  E: "É",
  F: "Ƒ",
  G: "Ğ",
  H: "Ħ",
  I: "Í",
  J: "Ĵ",
  K: "Ķ",
  L: "Ĺ",
  M: "Ḿ",
  N: "Ń",
  O: "Ó",
  P: "Ṕ",
  Q: "Q",
  R: "Ŕ",
  S: "Š",
  T: "Ť",
  U: "Ú",
  V: "Ṽ",
  W: "Ŵ",
  X: "Ẍ",
  Y: "Ý",
  Z: "Ž",
  a: "å",
  b: "ƀ",
  c: "ć",
  d: "ď",
  e: "é",
  f: "ƒ",
  g: "ğ",
  h: "ħ",
  i: "í",
  j: "ĵ",
  k: "ķ",
  l: "ĺ",
  m: "ḿ",
  n: "ń",
  o: "ó",
  p: "ṕ",
  q: "q",
  r: "ŕ",
  s: "š",
  t: "ť",
  u: "ú",
  v: "ṽ",
  w: "ŵ",
  x: "ẍ",
  y: "ý",
  z: "ž",
};

function createPseudoLocaleTranslations(tree: TranslationTree): TranslationTree {
  return Object.fromEntries(
    Object.entries(tree).map(([key, value]) => {
      if (typeof value !== "string") {
        return [key, createPseudoLocaleTranslations(value)];
      }

      return [key, pseudoLocalize(value)];
    })
  );
}

function pseudoLocalize(input: string): string {
  const placeholders: string[] = [];
  const maskedInterpolation = input.replace(/{{\s*[^}]+\s*}}/g, (match) => {
    const index = placeholders.push(match) - 1;
    return `⟪${index}⟫`;
  });
  const transformed = maskedInterpolation.replace(/[A-Za-z]/g, (character) => PSEUDO_MAP[character] ?? character);

  return `[${transformed}]`.replace(/⟪(\d+)⟫/g, (_match, index) => placeholders[Number(index)] ?? "");
}

const PSEUDO_TRANSLATIONS = createPseudoLocaleTranslations(EN_TRANSLATIONS);

export type CompanionTranslations = typeof EN_TRANSLATIONS;

export const DEFAULT_LANGUAGE = "en";

export const resources = {
  en: {
    translation: EN_TRANSLATIONS,
  },
  "en-XA": {
    translation: PSEUDO_TRANSLATIONS,
  },
} as const;
