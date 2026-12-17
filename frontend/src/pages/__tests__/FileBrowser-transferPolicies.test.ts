import { describe, expect, it } from "vitest";
import { formatCopyMoveTransferFailure, getCopyMoveConflictActions, targetResolutionPolicyForConflictResolution } from "../FileBrowser";

describe("targetResolutionPolicyForConflictResolution", () => {
  it("exposes all regular-file transfer policies", () => {
    expect(getCopyMoveConflictActions(null)).toEqual(["skip", "rename"]);
    expect(
      getCopyMoveConflictActions({
        incoming_file: { name: "source.txt", path: "source.txt", type: "file" } as never,
        existing_file: { name: "target.txt", path: "target.txt", type: "file" } as never,
      })
    ).toEqual(["skip", "overwrite", "overwrite-older", "rename"]);
    expect(targetResolutionPolicyForConflictResolution("skip")).toBe("skip");
    expect(targetResolutionPolicyForConflictResolution("overwrite")).toBe("replace");
    expect(targetResolutionPolicyForConflictResolution("overwrite-older")).toBe("replace_older");
    expect(targetResolutionPolicyForConflictResolution("rename")).toBe("ask");
  });
});

describe("formatCopyMoveTransferFailure", () => {
  const translate = (key: string) => key;

  it("distinguishes temporary retryable auth outages from confirmed auth expiry", () => {
    expect(
      formatCopyMoveTransferFailure(
        {
          status: "failed",
          replaced: false,
          effects: { source: "unchanged", destination: "unchanged" },
          error: { code: "transport", category: "auth_failed", detail: "Temporary outage", retryable: true },
        },
        translate
      )
    ).toBe("fileBrowser.copyMove.errorAuthTemporarilyUnavailable");

    expect(
      formatCopyMoveTransferFailure(
        {
          status: "failed",
          replaced: false,
          effects: { source: "unchanged", destination: "unchanged" },
          error: { code: "transport", category: "auth_failed", detail: "Expired", retryable: false },
        },
        translate
      )
    ).toBe("fileBrowser.copyMove.errorAuthFailed");
  });
});
