import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { useEffect, useState } from "preact/hooks";
import type { NativeEditStatusResponse } from "../types";
import { NativeEditStatus } from "./NativeEditStatus";

const STATUS: NativeEditStatusResponse = {
  runtimeAvailable: true,
  automaticSmbSupported: true,
  overall: "needs_attention",
  sessions: [
    {
      sessionId: "preview-session",
      originalName: "Quarterly report.docx",
      localName: "Quarterly report.docx",
      localNameAdjusted: false,
      state: "needs_attention",
      observation: "not_watching",
      syncPhase: "needs_attention",
      stateChangedAtEpochSeconds: Math.floor(Date.now() / 1000),
      pendingSnapshots: 1,
      needsAttention: "content_conflict",
      waitingForWriter: false,
      hasUncertainPublication: false,
      hasLocalOnlyPause: false,
      sizeBytes: 2_400_000,
      localSafety: "unverified",
      appNames: ["Word"],
      appUseAvailable: true,
      reclaimableBytes: null,
      discardReclaimableBytes: 4_800_000,
      discardVersion: "preview-local-version",
      conflictCopyConfirmed: false,
      confirmedConflictCopyPath: null,
      actions: ["download_edited_copy", "save_as_copy", "discard_local_edits", "resume_watching"],
    },
  ],
  retainedCopies: [],
  reclaimableBytes: 0,
  migrations: [],
  storage: {
    budgetBytes: 32 * 1024 ** 3,
    retainedWorkingFiles: 2_400_000,
    siblings: 0,
    snapshots: 2_400_000,
    partialTransfers: 0,
    outstandingReservations: 0,
    totalCharged: 4_800_000,
    sharedCaptureAllowance: 2_400_000,
    policySynced: true,
    autoCleanupEnabled: true,
    cleanupRetentionHours: 8,
  },
};

export function NativeEditStatusPreview() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    mockIPC(
      (command) => {
        if (command === "get_native_edit_status") return STATUS;
        if (command === "export_native_edit_copy" || command === "save_native_edit_as_copy") return true;
        if (command === "remove_stopped_native_edit_copies") return { outcomes: [] };
        return;
      },
      { shouldMockEvents: true }
    );
    setReady(true);
    return clearMocks;
  }, []);
  return ready ? <NativeEditStatus /> : null;
}
