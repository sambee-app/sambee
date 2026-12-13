import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearCachedAsyncData } from "../../hooks/useCachedAsyncData";
import { renderWithStyles as render } from "../../test/utils/renderWithStyles";
import type { NativeEditSettingUpdate, NativeEditSettings as SettingsData } from "../../types";
import { NativeEditingSettings } from "../NativeEditingSettings";

vi.mock("../../services/api", () => ({
  default: {
    getNativeEditSettings: vi.fn(),
    updateNativeEditSettings: vi.fn(),
  },
}));

import api from "../../services/api";

function settings(overrides?: Partial<SettingsData["policy"]>): SettingsData {
  const policy = {
    storage_budget_gib: 32,
    auto_cleanup_enabled: true,
    cleanup_retention_hours: 8,
    ...overrides,
  };
  return {
    policy,
    fields: {
      storage_budget_gib: {
        value: policy.storage_budget_gib,
        default_value: 32,
        min_value: 1,
        max_value: 4096,
        source: "default",
      },
      auto_cleanup_enabled: {
        value: policy.auto_cleanup_enabled,
        default_value: true,
        source: "default",
      },
      cleanup_retention_hours: {
        value: policy.cleanup_retention_hours,
        default_value: 8,
        min_value: 1,
        max_value: 720,
        source: "default",
      },
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("NativeEditingSettings", () => {
  beforeEach(() => {
    clearCachedAsyncData();
    vi.mocked(api.getNativeEditSettings).mockReset().mockResolvedValue(settings());
    vi.mocked(api.updateNativeEditSettings)
      .mockReset()
      .mockImplementation(async (update) => update);
  });

  it("loads settings, toggles automatic cleanup, and annotates retention when off", async () => {
    const user = userEvent.setup();
    render(<NativeEditingSettings />);

    const toggle = await screen.findByRole("switch", { name: "Automatic cleanup" });
    const retention = screen.getByRole("textbox", { name: "Automatic cleanup retention (hours)" });
    const budget = screen.getByRole("textbox", { name: "Storage budget (GiB)" });

    expect(toggle).toBeChecked();
    expect(retention).toHaveValue("8");
    expect(budget).toHaveValue("32");
    expect(retention).not.toHaveAccessibleDescription(/Inactive while automatic cleanup is off/);

    await user.click(toggle);
    expect(api.updateNativeEditSettings).toHaveBeenCalledExactlyOnceWith(
      { field: "auto_cleanup_enabled", value: false },
      expect.objectContaining({ signal: expect.anything() })
    );
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(retention).toHaveAccessibleDescription(/Inactive while automatic cleanup is off/);
  });

  it("validates bounds and saves committed numeric fields", async () => {
    const user = userEvent.setup();
    render(<NativeEditingSettings />);

    const retention = await screen.findByRole("textbox", { name: "Automatic cleanup retention (hours)" });
    const budget = screen.getByRole("textbox", { name: "Storage budget (GiB)" });

    await user.clear(retention);
    await user.type(retention, "721{Enter}");
    expect(api.updateNativeEditSettings).not.toHaveBeenCalled();
    expect(retention).toHaveAttribute("aria-invalid", "true");
    expect(retention).toHaveAccessibleDescription(/whole number from 1 to 720/);

    await user.clear(retention);
    await user.type(retention, "24{Enter}");
    expect(api.updateNativeEditSettings).toHaveBeenCalledExactlyOnceWith(
      { field: "cleanup_retention_hours", value: 24 },
      expect.objectContaining({ signal: expect.anything() })
    );
    await waitFor(() => expect(retention).toBeEnabled());
    expect(retention).toHaveValue("24");
    expect(retention).toHaveAttribute("aria-invalid", "false");

    await user.clear(budget);
    await user.type(budget, "0{Enter}");
    expect(api.updateNativeEditSettings).toHaveBeenCalledTimes(1);
    expect(budget).toHaveAttribute("aria-invalid", "true");

    await user.clear(budget);
    await user.type(budget, "64{Enter}");
    expect(api.updateNativeEditSettings).toHaveBeenCalledTimes(2);
    expect(api.updateNativeEditSettings).toHaveBeenLastCalledWith(
      { field: "storage_budget_gib", value: 64 },
      expect.objectContaining({ signal: expect.anything() })
    );
    await waitFor(() => expect(budget).toBeEnabled());
    expect(budget).toHaveValue("64");
  });

  it("retains save errors until edited and disables only the pending field", async () => {
    const save = deferred<NativeEditSettingUpdate>();
    vi.mocked(api.updateNativeEditSettings).mockReturnValueOnce(save.promise);
    render(<NativeEditingSettings />);

    const budget = await screen.findByRole("textbox", { name: "Storage budget (GiB)" });
    const retention = screen.getByRole("textbox", { name: "Automatic cleanup retention (hours)" });
    act(() => budget.focus());
    fireEvent.change(budget, { target: { value: "128" } });
    fireEvent.keyDown(budget, { key: "Enter" });
    expect(budget).toBeDisabled();
    expect(retention).toBeEnabled();

    await act(async () => save.reject({ response: { data: { detail: "Could not persist budget." } } }));
    expect(budget).toBeEnabled();
    expect(budget).toHaveAttribute("aria-invalid", "true");
    expect(budget).toHaveAccessibleDescription("Could not persist budget.");
  });

  it("offers retry on load failure and explains 404 update-required state", async () => {
    vi.mocked(api.getNativeEditSettings).mockRejectedValueOnce(new Error("Offline"));
    render(<NativeEditingSettings />);
    expect(
      await screen.findByText("Could not load native editing settings. Check the backend connection, then retry.")
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("switch", { name: "Automatic cleanup" })).toBeInTheDocument();
  });

  it("shows update-required message when the backend returns 404", async () => {
    vi.mocked(api.getNativeEditSettings).mockRejectedValueOnce({ response: { status: 404 } });
    render(<NativeEditingSettings />);
    expect(await screen.findByText("Update Sambee to configure native editing settings.")).toBeInTheDocument();
  });
});
