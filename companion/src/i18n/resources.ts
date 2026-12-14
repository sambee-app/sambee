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
    title: "Background Sync",
    subtitle: "Sync status of SMB files you open in desktop apps.",
    loading: "Loading background sync status…",
    runtimeUnavailable: "Background sync status is unavailable. Local Drives and desktop app selection remain available.",
    windowsOnly: "Automatic desktop app editing for shared files requires Windows. Local-drive editing remains available.",
    summary: "Companion tracks local copies even when Sambee is closed.",
    legacyRecoverySummary: "Export or discard the legacy items below to clear this notice. No current files need attention.",
    noActionsNeeded: "No action is needed for your current files.",
    overall: {
      needs_attention: "Sync needs attention",
      legacy_recovery_needs_attention: "Legacy edit recovery needs attention",
      syncing: "Syncing",
      waiting: "Waiting to sync",
      watching: "Watching local copy",
      ready: "Ready",
    },
    sessions: {
      title: "Current files",
      titleCount: "Current files ({{total}})",
      matches: "{{matched}} of {{total}} current files",
      recentTitle: "Recent files",
      recentCount: "Recent files ({{total}})",
      search: "Search by file name",
      clearSearch: "Clear search",
      noMatches: "No files match this name.",
      empty: "No current or recent files.",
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
      localName: "Local name: {{name}}. Companion adjusted this name for your operating system.",
      changedAt: "Updated: {{time}}",
      storage: "Local copy: {{size}} ({{reclaimable}} can be freed)",
      retainedSize: "Local copy: {{size}}",
      staleCopy: "This local copy may not match the current shared file.",
      review: "Review",
      watchingExplanation: "Companion is watching this file and will sync changes when you save.",
      syncCompleteExplanation: "Your latest saved version is synced. Companion will sync future saves.",
      syncingExplanation: "Syncing your latest saved changes…",
      waitingExplanation: "Your saved changes are waiting to sync.",
      stoppedExplanation: "Sync is paused. The local copy stays on your computer, and new saves will not sync.",
      removedExplanation: "The local copy was removed from your computer.",
    },
    attention: {
      working_file_missing: "The local copy is missing. Companion kept your sync record and did not download a new copy.",
      working_file_unreadable: "Companion cannot read the local copy. Check file permissions and try again.",
      snapshot_missing: "A saved copy of your changes is missing. Companion kept the local file and paused sync.",
      local_journal_recovery_required:
        "Sync is paused because Companion could not recover this file. Check local storage access and restart Companion.",
      authorization_recovery_required:
        "Your Sambee sign-in expired for this file. Resume editing or reopen the file in Sambee to continue syncing.",
      write_access_revoked:
        "You no longer have permission to save changes to this shared file. Contact your administrator and download your edited copy if needed.",
      destination_revision_changed: "The shared file location changed. Your local copy is still on your computer and can be exported.",
      content_conflict: "The shared file changed on the server. Your local changes were kept and the shared file was not overwritten.",
      remote_state_unverified:
        "Companion could not check the shared file on the server. It will try again, or you can export your local copy.",
      storage_budget_unavailable: "Local copy storage is full. Existing copies can still sync.",
      storage_budget_invalid: "The local storage limit is invalid. Sync settings from Sambee or restart Companion.",
      storage_free_space_unavailable: "Your computer is low on free disk space. Existing unsynced changes were kept.",
    },
    localSafety: {
      verified_safe: "Companion verified that this local copy is safe.",
      unverified: "This local copy is on your computer, but Companion has not verified that it is safe to remove.",
      unavailable: "Companion cannot verify this local copy. Do not remove it.",
    },
    appUse: {
      checking: "Checking for apps using this copy…",
      inUse: "In use by {{names}}",
      none: "No app detected",
      unavailable: "App check unavailable",
    },
    storage: {
      title: "Local copies",
      help: "Companion keeps local copies of shared files on your computer. To view the current shared file without changing your local copy, open the file in Sambee.",
      usage: "{{used}} used of {{budget}}",
      breakdown: "Other local files: {{siblings}} · Space you can free: {{reclaimable}}",
      unavailable: "Unavailable",
      bytes: "{{value}} B",
      kib: "{{value}} KiB",
      mib: "{{value}} MiB",
      gib: "{{value}} GiB",
      removed: "Removed {{name}}.",
      kept: "Kept {{name}}: {{reason}}.",
      reasons: {
        watching: "Companion is still watching this copy",
        working_file_missing: "the local copy is missing",
        digest_mismatch: "the copy has unsynced changes",
        app_in_use: "a desktop app is using it",
        check_inconclusive: "Companion could not verify it is safe to remove",
        pending_capture: "Companion is still preparing saved changes",
        pending_snapshot: "saved changes are still waiting to sync",
        uncertain_publication: "a previous save could not be confirmed",
        local_only_pause: "the copy is paused as local-only",
        needs_attention: "it needs attention first",
        no_confirmed_baseline: "Companion cannot verify it matches the shared file",
        already_removed: "it was already removed",
        unknown: "it is not safe to remove",
      },
    },
    migrations: {
      title: "Legacy edit recovery",
      description: "A previous manual edit was imported without uploading. Export a copy for safety, or discard it.",
      discard: "Discard legacy copy",
    },
    recovery: {
      title: "Local recovery attention",
      description:
        "Companion found {{count}} local recovery issue(s) at startup (such as a damaged local record or storage access error). Check Companion logs and follow the manual local-recovery steps in the Sambee Companion Support Reference.",
    },
    actions: {
      stop_watching: "Stop watching",
      resume_watching: "Resume watching",
      retry_sync: "Retry sync",
      check_publication_status: "Check save status",
      download_edited_copy: "Download edited copy",
      save_as_copy: "Save as copy",
      discard_local_edits: "Discard local edits",
      keep_local_copy_only: "Keep local copy only",
      resume_editing_session: "Resume editing",
      remove_local_copy: "Remove local copy",
      remove_stopped_local_copies: "Remove local copies",
      refresh: "Refresh status",
      refreshing: "Refreshing…",
      working: "Working…",
    },
    messages: {
      copyChanged: "The local copy changed. Refresh the status in Background Sync and review the file before continuing.",
      waitingForApp: "Waiting for the app to finish saving. Sync retries automatically; closing the file can help.",
      uncertainPublication:
        "Sambee could not confirm whether your last save finished. Companion can check the save status without uploading again.",
      localOnly: "Sync is paused as local-only. New saves will not upload automatically.",
      exportFinished: "Exported copy for {{name}}.",
      conflictCopyCreated: "Saved a separate copy at {{path}}.",
      actionCompleted: "Companion accepted the request and refreshed the status.",
    },
    errors: {
      actionFailed: "Companion could not complete this action. Refresh status and try again.",
      unavailable: "Status unavailable",
    },
    confirm: {
      title: "Confirm Companion action",
      body: "Confirm that Companion should run this action for the local copy.",
      closeDocumentsFirst: "Close any affected files in their desktop apps before continuing.",
      localVersionToDiscard: "Local file to discard: {{name}}",
      estimatedReclaimed: "Estimated space to free: {{size}}",
      discardWithoutCopyAck: "I saved my local changes elsewhere or agree to discard them.",
      continue: "Continue",
    },
  },
  preferences: {
    loading: "Loading preferences…",
    title: "Preferences",
    sections: {
      pairedBrowsers: "Trusted browser origins",
      localization: "Localization",
      automaticStorage: "Native editing",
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
      title: "Managed settings",
      loading: "Directory policy status is loading.",
      unavailable: "Directory policy is unavailable. Wait briefly and refresh its status, or restart the companion.",
      active: "The paired server manages Companion settings. Pair another server to change authority.",
      defaults:
        "No settings authority is selected. Defaults or the last valid settings remain active. Pair the intended server to select it.",
      revision: "Effective revision",
      refresh: "Refresh policy status",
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
      openStatus: "Open Background Sync",
      openStatusFailed: "Could not open Background Sync. Try again from the Companion tray menu.",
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
