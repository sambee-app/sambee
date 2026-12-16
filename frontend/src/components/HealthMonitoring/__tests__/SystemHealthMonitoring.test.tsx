import { createTheme, ThemeProvider } from "@mui/material";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { BrowserRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  extractActiveSmbConnectionIds,
  type SystemHealthViewState,
  useSystemHealthMonitoring,
} from "../../../hooks/useSystemHealthMonitoring";
import { publishHealthMonitoringSettingsChanged } from "../../../services/healthMonitoringEvents";
import { uninitializedTestCallback } from "../../../test/helpers/assertions";
import { renderWithStyles } from "../../../test/utils/renderWithStyles";
import { resolveHealthIndicatorColors } from "../../../theme/healthIndicatorColors";
import { resolveThemePalette } from "../../../theme/palette";
import { SambeeThemeProvider } from "../../../theme/ThemeContext";
import { getDefaultTheme } from "../../../theme/themes";
import type { HealthMonitoringClientPolicy, HealthMonitoringSnapshot } from "../../../types";
import { DesktopToolbarActions } from "../../FileBrowser/DesktopToolbarActions";
import { MobileToolbar } from "../../FileBrowser/MobileToolbar";
import HamburgerMenu from "../../Mobile/HamburgerMenu";
import { HealthMonitorIcon } from "../HealthStatusIcon";
import { SystemHealthDialog } from "../SystemHealthDialog";

vi.mock("../../../services/api", () => ({
  default: {
    getThemes: () => Promise.resolve({ themes: [], site_default_id: "sambee-light" }),
    getCurrentUser: () => Promise.resolve({ role: "admin" }),
    getHealthMonitoringClientPolicy: vi.fn(),
    getHealthMonitoringSnapshot: vi.fn(),
  },
}));

vi.mock(import("../../../services/companion"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    default: Object.assign(actual.default, { getDrivesCapacity: vi.fn() }),
    hasStoredSecret: vi.fn(() => true),
  };
});

import { HEALTH_REQUEST_TIMEOUT_MS } from "../../../hooks/healthPolling";
import { POLLING_RECOVERY_MS } from "../../../hooks/pollingRecovery";
import api from "../../../services/api";
import { authSession } from "../../../services/authSession";
import companionService from "../../../services/companion";

const baseSnapshot: HealthMonitoringSnapshot = {
  generated_at: "2026-11-13T12:00:00Z",
  thresholds: {
    memory_warning_tenths_percent: 850,
    memory_error_tenths_percent: 950,
    load_warning_hundredths: 75,
    load_error_hundredths: 90,
    available_space_warning_tenths_percent: 100,
    available_space_error_tenths_percent: 50,
  },
  summary: {
    severity: "ok",
    headline: "Available checks are OK; temperature is not available.",
    incomplete_coverage: true,
    coverage_notes: ["CPU temperature is not available."],
    last_updated_at: "2026-11-13T12:00:00Z",
  },
  host_memory: {
    severity: "ok",
    availability: "available",
    source: "/host/proc/meminfo",
    used_bytes: 4 * 1024 ** 3,
    available_bytes: 12 * 1024 ** 3,
    total_bytes: 16 * 1024 ** 3,
    used_tenths_percent: 250,
    used_percent: 25.0,
    warning_tenths_percent: 850,
    error_tenths_percent: 950,
    recovery_pending: false,
    sampled_at: "2026-11-13T12:00:00Z",
    age_seconds: 2.0,
    is_stale: false,
    message: null,
    action: null,
  },
  system_load: {
    severity: "ok",
    availability: "available",
    source: "/host/proc/loadavg, /host/proc/cpuinfo",
    logical_cpu_count: 8,
    normalized_1m: 0.25,
    normalized_5m: 0.4,
    normalized_15m: 0.35,
    evaluated_window: "5m",
    warning_hundredths: 75,
    error_hundredths: 90,
    recovery_pending: false,
    sampled_at: "2026-11-13T12:00:00Z",
    age_seconds: 2.0,
    is_stale: false,
    message: null,
    action: null,
  },
  cpu_temperature: {
    severity: "informational",
    availability: "unsupported",
    source_id: null,
    label: null,
    driver: null,
    source: "/host/sys",
    package_count: 0,
    assessed_package_count: 0,
    incomplete_coverage: true,
    current_millidegrees: null,
    detected_warning_millidegrees: null,
    detected_error_millidegrees: null,
    detected_limit_origin: null,
    effective_warning_millidegrees: null,
    effective_warning_origin: null,
    effective_error_millidegrees: null,
    effective_error_origin: null,
    warning_override_millidegrees: null,
    error_override_millidegrees: null,
    warning_exceeds_detected: false,
    error_exceeds_detected: false,
    override_state: "none",
    unusable_attributes: [],
    recovery_pending: false,
    sampled_at: null,
    age_seconds: null,
    is_stale: false,
    message: "No supported CPU package or Raspberry Pi CPU thermal sensor is exposed under /host/sys.",
    action: null,
  },
  container_memory: {
    severity: "informational",
    availability: "available",
    limit_state: "unlimited",
    source: "/sys/fs/cgroup",
    used_bytes: 128 * 1024 ** 2,
    cache_bytes: 256 * 1024 ** 2,
    working_set_bytes: 256 * 1024 ** 2,
    limit_bytes: null,
    used_tenths_percent: null,
    used_percent: null,
    warning_tenths_percent: null,
    error_tenths_percent: null,
    recovery_pending: false,
    sampled_at: "2026-11-13T12:00:00Z",
    age_seconds: 2.0,
    is_stale: false,
    message: "No memory limit configured.",
    action: null,
  },
  application_storage: [
    {
      id: "app-data",
      kind: "application_data",
      label: "Application data",
      source: "/app/data",
      semantics: "posix_unprivileged_blocks",
      severity: "ok",
      availability: "available",
      available_bytes: 40 * 1024 ** 3,
      total_bytes: 100 * 1024 ** 3,
      available_tenths_percent: 400,
      available_percent: 40.0,
      warning_tenths_percent: 100,
      error_tenths_percent: 50,
      recovery_pending: false,
      sampled_at: "2026-11-13T12:00:00Z",
      age_seconds: 5.0,
      is_stale: false,
      message: null,
      action: null,
    },
  ],
  smb_storage: [
    {
      id: "smb-1",
      kind: "smb",
      connection_id: "conn-1",
      label: "Media Archive With A Very Long Descriptive Connection Name",
      source: "//nas.local/media",
      semantics: "caller_quota",
      severity: "error",
      availability: "available",
      available_bytes: 18 * 1024 ** 3,
      total_bytes: 450 * 1024 ** 3,
      actual_free_bytes: 120 * 1024 ** 3,
      available_tenths_percent: 40,
      available_percent: 4.0,
      warning_tenths_percent: 100,
      error_tenths_percent: 50,
      recovery_pending: false,
      sampled_at: "2026-11-13T12:00:00Z",
      age_seconds: 5.0,
      is_stale: false,
      message: "Available space reflects the caller quota on this share.",
      action: "Free space or select another location.",
    },
  ],
};

const baseHealth: SystemHealthViewState = {
  visible: true,
  severity: "error",
  headline: "One storage volume has critically low free space.",
  incompleteCoverage: true,
  coverageNotes: baseSnapshot.summary.coverage_notes,
  lastUpdatedAt: baseSnapshot.summary.last_updated_at,
  backendUnavailable: false,
  snapshot: baseSnapshot,
  localDrives: [],
  companionUpdateRequired: false,
};

describe("System Health Monitoring UI and Hook", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("uses a common monitor symbol with distinct state badges and independent SVG masks", () => {
    const { container } = renderWithStyles(
      <div>
        <HealthMonitorIcon status="ok" />
        <HealthMonitorIcon status="warning" />
        <HealthMonitorIcon status="error" />
        <HealthMonitorIcon status="unknown" />
        <HealthMonitorIcon status="informational" />
      </div>
    );
    expect(container.querySelector('[data-health-shape="circle"]')).toBeTruthy();
    expect(container.querySelector('[data-health-shape="triangle"]')).toBeTruthy();
    expect(container.querySelector('[data-health-shape="octagon"]')).toBeTruthy();
    expect(container.querySelector('[data-health-status="unknown"][data-health-shape="question-circle"]')).toBeTruthy();
    expect(container.querySelector('[data-health-status="informational"][data-health-shape="info-circle"]')).toBeTruthy();
    const icons = container.querySelectorAll('svg[data-health-symbol="monitor-pulse"]');
    expect(icons).toHaveLength(5);
    const maskIds = Array.from(container.querySelectorAll("mask"), (mask) => mask.id);
    expect(new Set(maskIds).size).toBe(10);
    for (const icon of icons) {
      expect(icon.querySelector("g[stroke]")).toHaveAttribute("stroke", "currentColor");
      expect(icon.querySelector("g[fill]:not([stroke])")).toHaveAttribute("fill", "currentColor");
      for (const layer of icon.querySelectorAll("g[mask]")) {
        const maskId = layer.getAttribute("mask")?.slice("url(#".length, -1);
        expect(Array.from(icon.querySelectorAll("mask"), (mask) => mask.id)).toContain(maskId);
      }
    }
  });

  it.each(["unknown", "warning", "error", "ok"] as const)("puts the %s status color on the toolbar button, not the glyph", (severity) => {
    const config = getDefaultTheme("light");
    const theme = createTheme({ palette: resolveThemePalette(config) });
    const colors = resolveHealthIndicatorColors(config, theme.palette);
    theme.palette.healthIndicator = colors;
    renderWithStyles(
      <ThemeProvider theme={theme}>
        <DesktopToolbarActions
          onOpenHelp={vi.fn()}
          onOpenDocumentation={vi.fn()}
          onOpenSettings={vi.fn()}
          systemHealth={{ visible: true, severity, headline: "Health test", onOpen: vi.fn() }}
        />
      </ThemeProvider>
    );
    const button = screen.getByRole("button", { name: /^System health:/ });
    if (severity === "ok") {
      expect(getComputedStyle(button).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    } else {
      expect(button).toHaveStyle({ "background-color": colors[severity].background, color: colors[severity].foreground });
    }
  });

  it("shows the cached desktop icon without allowing the user to open health details", () => {
    const onOpen = vi.fn();
    renderWithStyles(
      <DesktopToolbarActions
        onOpenHelp={vi.fn()}
        onOpenDocumentation={vi.fn()}
        onOpenSettings={vi.fn()}
        systemHealth={{ visible: false, checkingVisibility: true, severity: "unknown", headline: "", onOpen }}
      />
    );
    const button = screen.getByRole("button", { name: /checking/i });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("filters active SMB connection IDs to at most two deduplicated non-local IDs", () => {
    expect(extractActiveSmbConnectionIds(["local-drive:root", "smb-a", "smb-a", "smb-b", "smb-c"])).toEqual(["smb-a", "smb-b"]);
  });

  it.each(["unsupported", "not_mounted"] as const)("shows optional CPU temperature as informational (%s)", async (availability) => {
    await act(async () => {
      render(
        <SambeeThemeProvider>
          <SystemHealthDialog
            open
            onClose={vi.fn()}
            health={{
              ...baseHealth,
              severity: "ok",
              snapshot: {
                ...baseSnapshot,
                cpu_temperature: { ...baseSnapshot.cpu_temperature, availability },
              },
            }}
          />
        </SambeeThemeProvider>
      );
    });
    const row = screen.getByRole("button", { name: /CPU temperature/ });
    expect(within(row).getByTestId("InfoOutlinedIcon")).toBeInTheDocument();
    expect(within(row).queryByTestId("HelpOutlineOutlinedIcon")).not.toBeInTheDocument();
    expect(screen.getByText("No issues found")).toBeInTheDocument();
  });

  it.each(["permission_denied", "invalid", "stale", "unavailable"] as const)(
    "keeps a question mark for required CPU data failures (%s)",
    async (availability) => {
      await act(async () => {
        render(
          <SambeeThemeProvider>
            <SystemHealthDialog
              open
              onClose={vi.fn()}
              health={{
                ...baseHealth,
                severity: "unknown",
                snapshot: {
                  ...baseSnapshot,
                  cpu_temperature: { ...baseSnapshot.cpu_temperature, severity: "unknown", availability },
                },
              }}
            />
          </SambeeThemeProvider>
        );
      });
      expect(within(screen.getByRole("button", { name: /CPU temperature/ })).getByTestId("HelpOutlineOutlinedIcon")).toBeInTheDocument();
      expect(screen.getByText("Some checks are unavailable")).toBeInTheDocument();
    }
  );

  it("groups storage by purpose, separates connection types from names, and expands only the selected metric", async () => {
    const health: SystemHealthViewState = {
      visible: true,
      severity: "error",
      headline: "One storage volume has critically low free space.",
      incompleteCoverage: true,
      coverageNotes: ["CPU temperature is not available.", "Update Companion to show drive space."],
      lastUpdatedAt: "2026-11-13T12:00:00Z",
      backendUnavailable: false,
      snapshot: {
        ...baseSnapshot,
        application_storage: [
          ...baseSnapshot.application_storage,
          ...baseSnapshot.application_storage.map((item) => ({
            ...item,
            id: "app-temp",
            kind: "application_temp" as const,
            label: "Temporary storage",
            source: "/tmp",
            available_bytes: 25 * 1024 ** 3,
            available_percent: 25,
            available_tenths_percent: 250,
          })),
        ],
      },
      localDrives: [
        {
          id: "companion-update-required",
          kind: "local_drive",
          label: "Local drives",
          is_placeholder: true,
          source: "Companion localhost:21549",
          semantics: "posix_unprivileged_blocks",
          severity: "unknown",
          availability: "unsupported",
          available_bytes: null,
          total_bytes: null,
          available_tenths_percent: null,
          available_percent: null,
          warning_tenths_percent: 100,
          error_tenths_percent: 50,
          recovery_pending: false,
          sampled_at: null,
          age_seconds: null,
          is_stale: false,
          message: "Update Companion to show drive space.",
          action: "Update Companion to show drive space.",
        },
      ],
      companionUpdateRequired: true,
    };

    await act(async () => {
      render(
        <SambeeThemeProvider>
          <SystemHealthDialog open={true} onClose={vi.fn()} health={health} />
        </SambeeThemeProvider>
      );
    });

    expect(screen.getByText("Action needed")).toBeInTheDocument();
    expect(screen.getByText("25% used")).toBeInTheDocument();
    expect(screen.getByText("18.0 GB free (4%)")).toBeInTheDocument();
    expect(screen.queryByText("No limit set")).not.toBeInTheDocument();
    expect(screen.getAllByText("Memory")).toHaveLength(2);
    expect(screen.getByText("128.0 MB used (0.8%)")).toBeInTheDocument();
    expect(screen.getByText("Media Archive With A Very Long Descriptive Connection Name")).toBeInTheDocument();
    expect(screen.getByText(/Free space or select another location\./)).toBeInTheDocument();
    expect(screen.getByText(/Update Companion to show drive space\./)).toBeInTheDocument();
    expect(screen.queryByText(/Source:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Warning ≥/)).not.toBeInTheDocument();
    expect(screen.queryByText("5 min (evaluated):")).not.toBeInTheDocument();
    expect(screen.queryByText(/CPU usage/i)).not.toBeInTheDocument();

    const server = within(screen.getByTestId("system-health-resource-overview"));
    const container = within(screen.getByTestId("system-health-container-overview"));
    expect(screen.queryByText("Sambee storage")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Container" })).toBeInTheDocument();
    expect(server.getByText("Memory")).toBeInTheDocument();
    expect(server.queryByText("Storage: application data")).not.toBeInTheDocument();
    expect(container.getByText("Memory")).toBeInTheDocument();
    expect(container.getByText("Storage: application data")).toBeInTheDocument();
    expect(container.getByText("Storage: temporary data")).toBeInTheDocument();
    expect(server.queryByText("Local drives")).not.toBeInTheDocument();
    expect(screen.getByText("Connection storage")).toBeInTheDocument();
    const storage = screen.getByTestId("system-health-connection-storage");
    const labels = within(storage).getAllByText(/Media Archive|Local drives/);
    expect(labels.map((label) => label.textContent)).toEqual([
      "Media Archive With A Very Long Descriptive Connection Name",
      "Local drives",
    ]);
    expect(within(storage).getByText("SMB connection")).toBeInTheDocument();
    expect(within(storage).queryByText("Local drive")).not.toBeInTheDocument();
    expect(within(storage).queryByText("Storage: application data")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Technical details" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog").querySelector('[data-health-symbol="monitor-pulse"]')).toBeNull();

    const user = userEvent.setup();
    const loadButton = screen.getByRole("button", { name: /Load average \(normalized\)/ });
    expect(within(loadButton).getByText("0.40")).toBeInTheDocument();
    expect(within(loadButton).queryByText("OK", { selector: "span" })).not.toBeInTheDocument();
    await user.click(loadButton);
    const loadDetails = within(screen.getByRole("region", { name: /Load average \(normalized\)/ }));
    expect(loadButton).toHaveAttribute("aria-expanded", "true");
    expect(loadDetails.getByText("5 min (evaluated):")).toBeInTheDocument();
    expect(loadDetails.getByText(/8 logical CPUs/)).toBeInTheDocument();
    expect(screen.getAllByText(/Source:/)).toHaveLength(1);
    expect(screen.queryByText("Capacity: 450.0 GB")).not.toBeInTheDocument();
    await user.click(loadButton);
    await waitFor(() => expect(screen.queryByText(/Source:/)).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: /^Media Archive/ }));
    const details = within(screen.getByRole("region", { name: /^Media Archive/ }));
    expect(screen.getAllByText("128.0 MB used (0.8%)")).toHaveLength(1);
    expect(screen.getAllByText("18.0 GB free (4%)")).toHaveLength(1);
    expect(screen.getAllByText("Media Archive With A Very Long Descriptive Connection Name")).toHaveLength(1);
    expect(details.queryByText(/128\.0 MB|4\.0% available|No memory limit/)).not.toBeInTheDocument();
    expect(details.queryByText(health.headline)).not.toBeInTheDocument();
    for (const note of health.coverageNotes) {
      expect(details.queryByText(note)).not.toBeInTheDocument();
    }
    expect(details.getByText("Capacity: 450.0 GB")).toBeInTheDocument();
    expect(details.queryByText(/Caller-available space/)).not.toBeInTheDocument();
    expect(details.getByText(/Total physical free on share/)).toBeInTheDocument();
    await user.click(container.getByRole("button", { name: /Storage: application data/ }));
    const containerStorageDetails = within(screen.getByRole("region", { name: /Storage: application data/ }));
    expect(containerStorageDetails.getByText("Capacity: 100.0 GB")).toBeInTheDocument();
    expect(containerStorageDetails.queryByText(/Unprivileged filesystem blocks|statvfs/)).not.toBeInTheDocument();
    await user.click(within(storage).getByRole("button", { name: /^Local drives/ }));
    const localDetails = within(screen.getByRole("region", { name: /^Local drives/ }));
    expect(localDetails.queryByText(/Unprivileged filesystem blocks|statvfs/)).not.toBeInTheDocument();
    const containerMemoryButton = container.getByRole("button", { name: /Memory/ });
    expect(within(containerMemoryButton).queryByText("Informational", { selector: "span" })).not.toBeInTheDocument();
    await user.click(containerMemoryButton);
    expect(screen.getByText(/No container memory limit is set; percentage alerts are disabled/)).toBeInTheDocument();
    expect(screen.getByText(/Percentage is based on total host memory/)).toBeInTheDocument();
  });

  it.each([
    { name: "missing", total_bytes: null, is_stale: false },
    { name: "zero", total_bytes: 0, is_stale: false },
    { name: "stale", total_bytes: baseSnapshot.host_memory.total_bytes, is_stale: true },
  ])("shows unlimited container bytes without a percentage when host memory is $name", async ({ total_bytes, is_stale }) => {
    await act(async () => {
      render(
        <SambeeThemeProvider>
          <SystemHealthDialog
            open
            onClose={vi.fn()}
            health={{
              ...baseHealth,
              snapshot: {
                ...baseSnapshot,
                host_memory: { ...baseSnapshot.host_memory, total_bytes, is_stale },
              },
            }}
          />
        </SambeeThemeProvider>
      );
    });
    const container = within(screen.getByTestId("system-health-container-overview"));
    expect(container.getByText("128.0 MB used")).toBeInTheDocument();
    expect(container.queryByText(/128\.0 MB used \(/)).not.toBeInTheDocument();
    await userEvent.setup().click(container.getByRole("button", { name: /Memory/ }));
    expect(screen.getByText(/No container memory limit is set; percentage alerts are disabled/)).toBeInTheDocument();
    expect(screen.queryByText(/Percentage is based on total host memory/)).not.toBeInTheDocument();
  });

  it("keeps a shared application and temporary filesystem as one container storage row", async () => {
    await act(async () => {
      render(
        <SambeeThemeProvider>
          <SystemHealthDialog
            open
            onClose={vi.fn()}
            health={{
              ...baseHealth,
              snapshot: {
                ...baseSnapshot,
                application_storage: baseSnapshot.application_storage.map((item) => ({
                  ...item,
                  kind: "application_combined",
                  label: "Application data and temporary storage",
                })),
              },
            }}
          />
        </SambeeThemeProvider>
      );
    });
    const container = within(screen.getByTestId("system-health-container-overview"));
    expect(container.getByRole("button", { name: /Storage: application data and temporary data/ })).toBeInTheDocument();
    expect(container.getAllByText("40.0 GB free (40%)")).toHaveLength(1);
    expect(container.queryByText("Storage: application data", { exact: true })).not.toBeInTheDocument();
    expect(container.queryByText("Storage: temporary data", { exact: true })).not.toBeInTheDocument();
  });

  it("shows each unavailable source once without raw messages or setup instructions", async () => {
    const source = baseSnapshot.host_memory.source;
    const health: SystemHealthViewState = {
      ...baseHealth,
      severity: "unknown",
      snapshot: {
        ...baseSnapshot,
        host_memory: {
          ...baseSnapshot.host_memory,
          severity: "unknown",
          availability: "not_mounted",
          total_bytes: null,
          used_bytes: null,
          available_bytes: null,
          used_percent: null,
          message: `Optional host mount ${source} is not configured.`,
          action: `Mount /proc/meminfo to ${source}:ro to enable monitoring.`,
        },
        container_memory: {
          ...baseSnapshot.container_memory,
          severity: "unknown",
          availability: "permission_denied",
          is_stale: true,
        },
      },
    };
    await act(async () => {
      render(
        <SambeeThemeProvider>
          <SystemHealthDialog open onClose={vi.fn()} health={health} />
        </SambeeThemeProvider>
      );
    });
    const user = userEvent.setup();
    const memoryButton = within(screen.getByTestId("system-health-resource-overview")).getByRole("button", { name: /^Memory/ });
    const containerButton = within(screen.getByTestId("system-health-container-overview")).getByRole("button", { name: /^Memory/ });
    await user.click(memoryButton);
    await user.click(containerButton);
    const memoryDetails = within(within(screen.getByTestId("system-health-resource-overview")).getByRole("region", { name: /^Memory/ }));
    const containerDetails = within(
      within(screen.getByTestId("system-health-container-overview")).getByRole("region", { name: /^Memory/ })
    );
    expect(screen.getByRole("dialog").textContent?.split(source)).toHaveLength(2);
    expect(memoryDetails.getByText(/Not available \(mount not configured\)/)).toBeInTheDocument();
    expect(containerDetails.getByText(/Permission denied · Old data/)).toBeInTheDocument();
    expect(screen.queryByText(/Optional host mount|Mount \/proc\/meminfo|No supported CPU package/)).not.toBeInTheDocument();
  });

  it("shows finite container usage once and retains its separate memory limit", async () => {
    await act(async () => {
      render(
        <SambeeThemeProvider>
          <SystemHealthDialog
            open
            onClose={vi.fn()}
            health={{
              ...baseHealth,
              snapshot: {
                ...baseSnapshot,
                container_memory: {
                  ...baseSnapshot.container_memory,
                  severity: "ok",
                  limit_state: "finite",
                  limit_bytes: 512 * 1024 ** 2,
                  used_percent: 25,
                  warning_tenths_percent: 850,
                  error_tenths_percent: 950,
                },
              },
            }}
          />
        </SambeeThemeProvider>
      );
    });
    await userEvent.setup().click(within(screen.getByTestId("system-health-container-overview")).getByRole("button", { name: /Memory/ }));
    expect(screen.getAllByText("128.0 MB used (25%)")).toHaveLength(1);
    expect(screen.getByText("File cache: 256.0 MB")).toBeInTheDocument();
    expect(screen.queryByText("256.0 MB used (25%)")).not.toBeInTheDocument();
    expect(screen.getByText("Memory limit: 512.0 MB")).toBeInTheDocument();
    expect(screen.queryByText("No limit set")).not.toBeInTheDocument();
  });

  it("marks server readings as out of date without hiding current local-drive health", async () => {
    const localDrives = baseSnapshot.application_storage.map((item) => ({
      ...item,
      id: "local",
      kind: "local_drive" as const,
      label: "Local disk",
    }));
    await act(async () => {
      render(
        <SambeeThemeProvider>
          <SystemHealthDialog
            open
            onClose={vi.fn()}
            health={{ ...baseHealth, severity: "unknown", backendUnavailable: true, localDrives }}
          />
        </SambeeThemeProvider>
      );
    });

    expect(
      screen.getByText("Cannot update server checks. Checks retry automatically. Check your network connection if this continues.")
    ).toBeInTheDocument();
    const resources = within(screen.getByTestId("system-health-resource-overview"));
    const container = within(screen.getByTestId("system-health-container-overview"));
    expect(resources.getAllByText("Out of date")).toHaveLength(3);
    expect(container.getAllByText("Out of date")).toHaveLength(2);
    expect(container.getByRole("button", { name: /Storage: application data Out of date/ })).toBeInTheDocument();
    expect(resources.queryByText("25% used")).not.toBeInTheDocument();
    expect(resources.queryByText("0.40")).not.toBeInTheDocument();
    const storage = within(screen.getByTestId("system-health-connection-storage"));
    expect(storage.getAllByText("Out of date")).toHaveLength(1);
    expect(storage.getByText("Local drive")).toBeInTheDocument();
    expect(storage.getByText("40.0 GB free (40%)")).toBeInTheDocument();
    expect(storage.getByTitle("OK")).toBeInTheDocument();
    expect(storage.queryByText("18.0 GB free (4%)")).not.toBeInTheDocument();
  });

  it("does not present stale storage values as current and offers only Close", async () => {
    const onClose = vi.fn();
    await act(async () => {
      render(
        <SambeeThemeProvider>
          <SystemHealthDialog
            open
            onClose={onClose}
            health={{
              ...baseHealth,
              snapshot: {
                ...baseSnapshot,
                smb_storage: baseSnapshot.smb_storage.map((item) => ({
                  ...item,
                  is_stale: true,
                  availability: "stale",
                  severity: "unknown",
                })),
              },
            }}
          />
        </SambeeThemeProvider>
      );
    });
    expect(screen.getByText("Out of date")).toBeInTheDocument();
    expect(screen.queryByText("18.0 GB free (4%)")).not.toBeInTheDocument();
    const user = userEvent.setup();
    expect(screen.queryByRole("button", { name: /retry|refresh/i })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("does not show a load value when the five-minute average is unavailable", async () => {
    await act(async () => {
      render(
        <SambeeThemeProvider>
          <SystemHealthDialog
            open
            onClose={vi.fn()}
            health={{
              ...baseHealth,
              snapshot: {
                ...baseSnapshot,
                system_load: {
                  ...baseSnapshot.system_load,
                  severity: "unknown",
                  availability: "collecting",
                  normalized_5m: null,
                },
              },
            }}
          />
        </SambeeThemeProvider>
      );
    });
    const loadButton = screen.getByRole("button", { name: /Load average \(normalized\)/ });
    expect(within(loadButton).getByText("Checking")).toBeInTheDocument();
    expect(within(loadButton).queryByText("0.40")).not.toBeInTheDocument();
  });

  it("returns focus to the main Sambee icon after opening System health from the mobile drawer and closing the dialog", async () => {
    const health: SystemHealthViewState = {
      visible: true,
      severity: "ok",
      headline: "All monitored checks are OK.",
      incompleteCoverage: false,
      coverageNotes: [],
      lastUpdatedAt: "2026-11-13T12:00:00Z",
      backendUnavailable: false,
      snapshot: baseSnapshot,
      localDrives: [],
      companionUpdateRequired: false,
    };

    function MobileFlowHarness() {
      const [drawerOpen, setDrawerOpen] = useState(false);
      const [dialogOpen, setDialogOpen] = useState(false);
      const triggerRef = useRef<HTMLElement | null>(null);
      const [restoreEl, setRestoreEl] = useState<HTMLElement | null>(null);

      return (
        <SambeeThemeProvider>
          <BrowserRouter>
            <MobileToolbar
              searchProvider={{
                id: "navigate",
                sourceKey: "demo",
                placeholder: "Navigate",
                minQueryLength: 0,
                debounceMs: 150,
                fetchResults: async () => [],
                onSelect: () => undefined,
                getStatusInfo: () => null,
              }}
              showSearch={false}
              onOpenMenu={() => {
                if (document.activeElement instanceof HTMLElement) {
                  triggerRef.current = document.activeElement;
                }
                setDrawerOpen(true);
              }}
              onNavigateUp={vi.fn()}
              canNavigateUp={false}
            />
            <HamburgerMenu
              open={drawerOpen}
              onClose={() => setDrawerOpen(false)}
              connections={[]}
              selectedConnectionId=""
              onConnectionChange={vi.fn()}
              onNavigateToRoot={vi.fn()}
              onOpenDocumentation={vi.fn()}
              onOpenSettings={vi.fn()}
              systemHealth={{
                visible: true,
                severity: "ok",
                headline: health.headline,
                onOpen: () => {
                  setRestoreEl(triggerRef.current);
                  setDialogOpen(true);
                },
              }}
              onLogout={vi.fn()}
            />
            <SystemHealthDialog open={dialogOpen} onClose={() => setDialogOpen(false)} health={health} restoreFocusEl={restoreEl} />
          </BrowserRouter>
        </SambeeThemeProvider>
      );
    }

    const user = userEvent.setup();
    await act(async () => {
      render(<MobileFlowHarness />);
    });

    // Mobile toolbar has NO duplicate health button
    expect(screen.queryByLabelText(/System health:/)).not.toBeInTheDocument();

    const sambeeMenuButton = screen.getByLabelText("Open menu");
    await user.click(sambeeMenuButton);

    const drawerHealthItem = await screen.findByText("System health");
    const drawerHealthButton = screen.getByRole("button", { name: /system health/i });
    expect(drawerHealthButton.querySelector('[data-health-symbol="monitor-pulse"]')).toBeNull();
    expect(drawerHealthButton.querySelector('[data-health-shape="circle"]')).not.toBeNull();
    await user.click(drawerHealthItem);

    // Drawer closes and details dialog opens
    expect(await screen.findByRole("heading", { name: "System Health" })).toBeInTheDocument();

    const closeButton = screen.getByRole("button", { name: "Close" });
    await user.click(closeButton);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(document.activeElement).toBe(sambeeMenuButton);
  });

  describe("optional Companion and required drive data", () => {
    beforeEach(() => {
      vi.mocked(api.getHealthMonitoringClientPolicy).mockReset().mockResolvedValue({
        enabled: true,
        permitted: true,
        thresholds: baseSnapshot.thresholds,
        summary_poll_seconds: 15,
        dialog_poll_seconds: 5,
        host_stale_seconds: 15,
        storage_stale_seconds: 180,
      });
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockReset()
        .mockResolvedValue({ ...baseSnapshot, smb_storage: [] });
      vi.mocked(companionService.getDrivesCapacity).mockReset().mockResolvedValue({
        generated_at: baseSnapshot.generated_at,
        items: [],
      });
    });

    it.each(["unavailable", "unpaired", "pending_local_approval", "detecting"] as const)(
      "shows an informational Local drives row without blocking healthy checks when Companion is %s",
      async (companionStatus) => {
        function HealthDialog() {
          const health = useSystemHealthMonitoring({
            authenticated: true,
            activeConnectionIds: [],
            dialogOpen: true,
            companionStatus,
            companionLifecycleStatus: null,
          });
          return <SystemHealthDialog open onClose={vi.fn()} health={health} />;
        }
        await act(async () => {
          render(
            <SambeeThemeProvider>
              <HealthDialog />
            </SambeeThemeProvider>
          );
        });

        await waitFor(() => expect(screen.getByText("No issues found")).toBeInTheDocument());
        const row = screen.getByRole("button", { name: /Local drives/ });
        expect(within(row).getByTestId("InfoOutlinedIcon")).toBeInTheDocument();
        expect(within(row).queryByTestId("HelpOutlineOutlinedIcon")).not.toBeInTheDocument();
        expect(within(row).getByText("Check Companion in Settings > Local Drives.")).toBeInTheDocument();
        expect(companionService.getDrivesCapacity).not.toHaveBeenCalled();
      }
    );

    it.each(["pairing", "authentication", "capacity"] as const)("keeps %s failures as required missing data", async (failure) => {
      if (failure === "capacity") {
        vi.mocked(companionService.getDrivesCapacity).mockRejectedValue(new Error("Companion unreachable"));
      }
      const { result } = renderHook(() =>
        useSystemHealthMonitoring({
          authenticated: true,
          activeConnectionIds: [],
          dialogOpen: false,
          companionStatus: failure === "pairing" ? "needs_repair" : "paired",
          companionLifecycleStatus: failure === "authentication" ? "auth_failed" : null,
        })
      );
      await waitFor(() => {
        expect(result.current.visible).toBe(true);
        expect(result.current.snapshot).not.toBeNull();
        expect(result.current.localDrives[0]?.severity).toBe("unknown");
      });
      expect(result.current.severity).toBe("unknown");

      await act(async () => {
        render(
          <SambeeThemeProvider>
            <SystemHealthDialog open onClose={vi.fn()} health={result.current} />
          </SambeeThemeProvider>
        );
      });
      expect(within(screen.getByRole("button", { name: /Local drives/ })).getByTestId("HelpOutlineOutlinedIcon")).toBeInTheDocument();
    });
  });

  it("handles older Companion 404 compatibility, evaluates local-drive thresholds, and writes nothing to browser storage", async () => {
    vi.mocked(api.getHealthMonitoringClientPolicy).mockResolvedValue({
      enabled: true,
      permitted: true,
      thresholds: baseSnapshot.thresholds,
      summary_poll_seconds: 15,
      dialog_poll_seconds: 5,
      host_stale_seconds: 15,
      storage_stale_seconds: 180,
    });
    vi.mocked(api.getHealthMonitoringSnapshot).mockResolvedValue({
      ...baseSnapshot,
      smb_storage: [],
      summary: {
        severity: "ok",
        headline: "All monitored checks are OK.",
        incomplete_coverage: false,
        coverage_notes: [],
        last_updated_at: "2026-11-13T12:00:00Z",
      },
    });
    vi.mocked(companionService.getDrivesCapacity).mockRejectedValueOnce({
      response: { status: 404, data: { detail: "Not Found" } },
    });

    const localSetItemSpy = vi.spyOn(window.localStorage, "setItem");
    const sessionSetItemSpy = vi.spyOn(window.sessionStorage, "setItem");

    const { result } = renderHook(() =>
      useSystemHealthMonitoring({
        authenticated: true,
        activeConnectionIds: ["smb-1"],
        dialogOpen: false,
        companionStatus: "paired",
        companionLifecycleStatus: null,
      })
    );

    await waitFor(() => {
      expect(result.current.visible).toBe(true);
      expect(result.current.companionUpdateRequired).toBe(true);
    });

    expect(result.current.severity).toBe("unknown");
    expect(result.current.localDrives[0]?.label).toBe("Local drives");
    expect(result.current.localDrives[0]?.is_placeholder).toBe(true);
    expect(result.current.headline).toContain("Update Companion to show drive space");
    expect(localSetItemSpy).not.toHaveBeenCalled();
    expect(sessionSetItemSpy).not.toHaveBeenCalled();
  });

  describe("polling lifecycle", () => {
    const permittedPolicy: HealthMonitoringClientPolicy = {
      enabled: true,
      permitted: true,
      thresholds: baseSnapshot.thresholds,
      summary_poll_seconds: 15,
      dialog_poll_seconds: 5,
      host_stale_seconds: 15,
      storage_stale_seconds: 180,
    };
    const options = {
      authenticated: true,
      activeConnectionIds: ["smb-1"],
      dialogOpen: false,
      companionStatus: "paired" as const,
      companionLifecycleStatus: null,
    };

    beforeEach(() => {
      vi.useFakeTimers();
      sessionStorage.clear();
      vi.mocked(api.getHealthMonitoringClientPolicy).mockReset().mockResolvedValue(permittedPolicy);
      vi.mocked(api.getHealthMonitoringSnapshot).mockReset().mockResolvedValue(baseSnapshot);
      vi.mocked(companionService.getDrivesCapacity).mockReset().mockResolvedValue({
        generated_at: baseSnapshot.generated_at,
        items: [],
      });
    });

    afterEach(() => {
      cleanup();
      sessionStorage.clear();
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("restores the icon on reload when the server does not require sign-in", async () => {
      vi.spyOn(authSession, "getAccessToken").mockReturnValue(null);
      const userId = vi.spyOn(authSession, "getUserId").mockReturnValue(null);
      const first = renderHook(() => useSystemHealthMonitoring(options));
      await act(async () => {});
      expect(first.result.current.visible).toBe(true);
      first.unmount();

      vi.mocked(api.getHealthMonitoringClientPolicy).mockImplementation(() => new Promise(() => undefined));
      const reload = renderHook(() => useSystemHealthMonitoring(options));
      expect(reload.result.current).toMatchObject({ visible: false, checkingVisibility: true });
      reload.unmount();

      userId.mockReturnValue("signed-in-health-layout-user");
      const signedIn = renderHook(() => useSystemHealthMonitoring(options));
      expect(signedIn.result.current.checkingVisibility).toBe(false);
    });

    it("restores the last confirmed visibility only for the same user and applies a changed policy", async () => {
      const userId = vi.spyOn(authSession, "getUserId").mockReturnValue("health-layout-user");
      const first = renderHook(() => useSystemHealthMonitoring(options));
      await act(async () => {});
      expect(first.result.current.visible).toBe(true);
      first.unmount();

      vi.mocked(api.getHealthMonitoringSnapshot).mockClear();
      vi.mocked(companionService.getDrivesCapacity).mockClear();
      vi.mocked(api.getHealthMonitoringClientPolicy).mockImplementation(() => new Promise(() => undefined));
      userId.mockReturnValue("other-health-layout-user");
      const other = renderHook(() => useSystemHealthMonitoring(options));
      expect(other.result.current.checkingVisibility).toBe(false);
      other.unmount();

      userId.mockReturnValue("health-layout-user");
      let resolvePolicy: (policy: HealthMonitoringClientPolicy) => void = uninitializedTestCallback;
      vi.mocked(api.getHealthMonitoringClientPolicy).mockReturnValueOnce(
        new Promise((resolve) => {
          resolvePolicy = resolve;
        })
      );
      const reload = renderHook(() => useSystemHealthMonitoring(options));
      expect(reload.result.current).toMatchObject({ visible: false, checkingVisibility: true });
      expect(api.getHealthMonitoringSnapshot).not.toHaveBeenCalled();
      expect(companionService.getDrivesCapacity).not.toHaveBeenCalled();
      await act(async () => resolvePolicy({ ...permittedPolicy, permitted: false }));
      expect(reload.result.current).toMatchObject({ visible: false, checkingVisibility: false });
      reload.unmount();

      const hidden = renderHook(() => useSystemHealthMonitoring(options));
      expect(hidden.result.current).toMatchObject({ visible: false, checkingVisibility: false });
    });

    it("hides the pending icon on timeout without saving the failure as a decision", async () => {
      vi.spyOn(authSession, "getUserId").mockReturnValue("health-layout-timeout-user");
      const first = renderHook(() => useSystemHealthMonitoring(options));
      await act(async () => {});
      expect(first.result.current.visible).toBe(true);
      first.unmount();

      vi.mocked(api.getHealthMonitoringClientPolicy).mockReturnValueOnce(new Promise(() => undefined));
      const reload = renderHook(() => useSystemHealthMonitoring(options));
      expect(reload.result.current.checkingVisibility).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(HEALTH_REQUEST_TIMEOUT_MS));
      expect(reload.result.current).toMatchObject({ visible: false, checkingVisibility: false });
      reload.unmount();

      const retry = renderHook(() => useSystemHealthMonitoring(options));
      expect(retry.result.current.checkingVisibility).toBe(true);
      await act(async () => {});
      expect(retry.result.current).toMatchObject({ visible: true, checkingVisibility: false });
    });

    it("rechecks policy and both metric sources each time the dialog opens", async () => {
      const { rerender } = renderHook(({ dialogOpen }) => useSystemHealthMonitoring({ ...options, dialogOpen }), {
        initialProps: { dialogOpen: false },
      });
      await act(async () => {});

      await act(async () => {
        rerender({ dialogOpen: true });
      });
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(2);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(2);
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(2);

      await act(async () => {
        rerender({ dialogOpen: false });
      });
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(2);

      await act(async () => {
        rerender({ dialogOpen: true });
      });
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(3);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(4);
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(4);
    });

    it("stops metric requests if permission is revoked before the dialog opens", async () => {
      const { result, rerender } = renderHook(({ dialogOpen }) => useSystemHealthMonitoring({ ...options, dialogOpen }), {
        initialProps: { dialogOpen: false },
      });
      await act(async () => {});
      vi.mocked(api.getHealthMonitoringClientPolicy).mockResolvedValue({
        ...permittedPolicy,
        permitted: false,
        thresholds: null,
      });

      await act(async () => {
        rerender({ dialogOpen: true });
      });
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(2);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(1);
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(1);
      expect(result.current.visible).toBe(false);
    });

    it("retries a collecting check before the normal poll", async () => {
      vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(
        async (): Promise<HealthMonitoringSnapshot> => ({
          ...baseSnapshot,
          generated_at: new Date().toISOString(),
          smb_storage: baseSnapshot.smb_storage.map((item) => ({
            ...item,
            availability: "collecting",
            severity: "unknown",
          })),
        })
      );
      renderHook(() => useSystemHealthMonitoring(options));
      await act(async () => {});

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_999);
      });
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(2);
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(1);
    });

    it.each([
      { enabled: false, permitted: false },
      { enabled: true, permitted: false },
    ])("rechecks policy without metric requests while denied: %o", async (initialPolicy) => {
      vi.mocked(api.getHealthMonitoringClientPolicy)
        .mockResolvedValueOnce({ ...permittedPolicy, ...initialPolicy, thresholds: null })
        .mockResolvedValue(permittedPolicy);
      const { result } = renderHook(() => useSystemHealthMonitoring(options));
      await act(async () => {});
      await act(async () => {
        await vi.advanceTimersByTimeAsync(59_999);
      });
      expect(result.current.visible).toBe(false);
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(1);
      expect(api.getHealthMonitoringSnapshot).not.toHaveBeenCalled();
      expect(companionService.getDrivesCapacity).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(2);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(1);
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(1);
      expect(result.current.visible).toBe(true);
    });

    it.each([10_000, 120_000])("rechecks policy on return after %i ms hidden and stops on sign-out", async (hiddenMs) => {
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      vi.mocked(api.getHealthMonitoringClientPolicy)
        .mockResolvedValueOnce({ ...permittedPolicy, enabled: false, permitted: false, thresholds: null })
        .mockResolvedValue(permittedPolicy);
      const { result, rerender } = renderHook(({ authenticated }) => useSystemHealthMonitoring({ ...options, authenticated }), {
        initialProps: { authenticated: true },
      });
      await act(async () => {});
      await act(async () => {
        visibility.mockReturnValue("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await act(async () => {
        publishHealthMonitoringSettingsChanged();
        await vi.advanceTimersByTimeAsync(hiddenMs);
      });
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(1);
      expect(api.getHealthMonitoringSnapshot).not.toHaveBeenCalled();

      await act(async () => {
        visibility.mockReturnValue("visible");
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(result.current.visible).toBe(true);
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(2);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(1);

      await act(async () => {
        rerender({ authenticated: false });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(result.current.visible).toBe(false);
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(2);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(1);
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(1);
    });

    it.each([true, false])("keeps the desktop icon in place until an expired policy is rechecked (permitted: %s)", async (permitted) => {
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      const { result } = renderHook(() => useSystemHealthMonitoring(options));
      await act(async () => {});
      expect(result.current.visible).toBe(true);
      vi.mocked(api.getHealthMonitoringSnapshot).mockClear();
      vi.mocked(companionService.getDrivesCapacity).mockClear();
      await act(async () => {
        visibility.mockReturnValue("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(120_000);
      });

      let resolvePolicy: (policy: HealthMonitoringClientPolicy) => void = uninitializedTestCallback;
      vi.mocked(api.getHealthMonitoringClientPolicy)
        .mockRejectedValueOnce(new Error("Backend unavailable"))
        .mockReturnValueOnce(
          new Promise((resolve) => {
            resolvePolicy = resolve;
          })
        );
      await act(async () => {
        visibility.mockReturnValue("visible");
        window.dispatchEvent(new Event("focus"));
      });
      expect(result.current).toMatchObject({ visible: false, checkingVisibility: true, snapshot: null });
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(result.current.checkingVisibility).toBe(true);
      expect(api.getHealthMonitoringSnapshot).not.toHaveBeenCalled();
      expect(companionService.getDrivesCapacity).not.toHaveBeenCalled();

      await act(async () => resolvePolicy({ ...permittedPolicy, permitted }));
      expect(result.current).toMatchObject({ visible: permitted, checkingVisibility: false });
    });

    it("rechecks policy immediately after local settings changes", async () => {
      vi.mocked(api.getHealthMonitoringClientPolicy)
        .mockResolvedValueOnce({ ...permittedPolicy, enabled: false, permitted: false, thresholds: null })
        .mockResolvedValue(permittedPolicy);
      const { result } = renderHook(() => useSystemHealthMonitoring(options));
      await act(async () => {});
      expect(result.current.visible).toBe(false);
      await act(async () => {
        publishHealthMonitoringSettingsChanged();
      });
      expect(result.current.visible).toBe(true);
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(2);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(1);
    });

    it("does not grant access when a policy recheck fails and retries promptly", async () => {
      vi.mocked(api.getHealthMonitoringClientPolicy)
        .mockResolvedValueOnce({ ...permittedPolicy, permitted: false, thresholds: null })
        .mockRejectedValueOnce(new Error("Backend unavailable"))
        .mockResolvedValue(permittedPolicy);
      const { result } = renderHook(() => useSystemHealthMonitoring(options));
      await act(async () => {});
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(2);
      expect(result.current.visible).toBe(false);
      expect(api.getHealthMonitoringSnapshot).not.toHaveBeenCalled();
      expect(companionService.getDrivesCapacity).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(3);
      expect(result.current.visible).toBe(true);
    });

    const advance = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };

    const freshSnapshot = (): HealthMonitoringSnapshot => {
      const sample = <T,>(metric: T) => ({ ...metric, sampled_at: new Date().toISOString(), age_seconds: 0 });
      return {
        ...baseSnapshot,
        host_memory: sample(baseSnapshot.host_memory),
        system_load: sample(baseSnapshot.system_load),
        container_memory: sample(baseSnapshot.container_memory),
        application_storage: baseSnapshot.application_storage.map((metric) => sample({ ...metric, severity: "ok" })),
        smb_storage: baseSnapshot.smb_storage.map((metric) => sample({ ...metric, severity: "ok" })),
      };
    };

    const healthyCapacity = (): Awaited<ReturnType<typeof companionService.getDrivesCapacity>> => ({
      generated_at: new Date().toISOString(),
      items: [
        {
          id: "c",
          name: "System",
          drive_type: "fixed",
          availability: "available",
          semantics: "caller_quota",
          available_bytes: 50,
          total_bytes: 100,
          sampled_at: new Date().toISOString(),
          age_seconds: 0,
          is_stale: false,
        },
      ],
    });

    it("waits for new paired-drive readings after monitoring is re-enabled", async () => {
      vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => freshSnapshot());
      vi.mocked(companionService.getDrivesCapacity)
        .mockImplementationOnce(async () => healthyCapacity())
        .mockRejectedValueOnce(new Error("network"))
        .mockImplementation(async () => healthyCapacity());
      const { result } = renderHook(() => useSystemHealthMonitoring(options));
      await act(async () => {});
      expect(result.current.localDrives[0]?.label).toBe("System");

      vi.mocked(api.getHealthMonitoringClientPolicy).mockResolvedValueOnce({ ...permittedPolicy, enabled: false });
      await act(async () => {
        publishHealthMonitoringSettingsChanged();
      });
      expect(result.current.visible).toBe(false);

      await act(async () => {
        publishHealthMonitoringSettingsChanged();
      });
      expect(result.current.visible).toBe(true);
      expect(result.current.snapshot).not.toBeNull();
      expect(result.current.severity).toBe("unknown");
      expect(result.current.localDrives[0]).toMatchObject({ is_placeholder: true, severity: "unknown" });

      await advance(2_000);
      expect(result.current.severity).toBe("ok");
      expect(result.current.localDrives[0]?.label).toBe("System");
    });

    it("replaces the update prompt when a later capacity request succeeds", async () => {
      vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => freshSnapshot());
      vi.mocked(companionService.getDrivesCapacity)
        .mockRejectedValueOnce({ response: { status: 404, data: { detail: "Not Found" } } })
        .mockImplementation(async () => healthyCapacity());
      const { result, rerender } = renderHook((props) => useSystemHealthMonitoring(props), { initialProps: options });
      await act(async () => {});
      expect(result.current.companionUpdateRequired).toBe(true);
      expect(result.current.localDrives[0]?.id).toBe("companion-update-required");

      await act(async () => {
        rerender({ ...options, activeConnectionIds: ["smb-2"] });
      });
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(2);
      expect(result.current.companionUpdateRequired).toBe(false);
      expect(result.current.severity).toBe("ok");
      expect(result.current.localDrives[0]?.label).toBe("System");
    });

    it("keeps a fresh storage warning during a failed poll and expires the warning during a sustained outage", async () => {
      const snapshot = freshSnapshot();
      snapshot.application_storage = snapshot.application_storage.map((metric) => ({ ...metric, severity: "warning", age_seconds: 160 }));
      vi.mocked(api.getHealthMonitoringSnapshot).mockResolvedValueOnce(snapshot).mockRejectedValue(new Error("network"));
      const { result } = renderHook(() => useSystemHealthMonitoring(options));
      await act(async () => {});

      await advance(15_000);
      expect(result.current.severity).toBe("warning");
      expect(result.current.retryNotes).toEqual([expect.stringContaining("Sambee will retry")]);
      await advance(5_000);
      expect(result.current.severity).toBe("unknown");
      expect(result.current.snapshot?.application_storage[0]?.is_stale).toBe(true);

      vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => freshSnapshot());
      await advance(10_000);
      expect(result.current.severity).toBe("ok");
    });

    it("lets server polls finish while a Companion request stalls and ignores the late capacity response", async () => {
      let finishCapacity!: (value: Awaited<ReturnType<typeof companionService.getDrivesCapacity>>) => void;
      vi.mocked(companionService.getDrivesCapacity).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishCapacity = resolve;
          })
      );
      vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => freshSnapshot());
      const { result } = renderHook(() => useSystemHealthMonitoring({ ...options, dialogOpen: true }));
      await act(async () => {});
      await advance(5_000);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(2);
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(1);
      await advance(HEALTH_REQUEST_TIMEOUT_MS - 5_000 + 2_000);
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(2);
      expect(result.current.retryNotes).toEqual([]);
      await act(async () => {
        finishCapacity({
          generated_at: baseSnapshot.generated_at,
          items: [
            {
              id: "late",
              name: "Late response",
              drive_type: "fixed",
              availability: "available",
              semantics: "caller_quota",
              available_bytes: 0,
              total_bytes: 100,
              sampled_at: baseSnapshot.generated_at,
              age_seconds: 0,
              is_stale: false,
            },
          ],
        });
      });
      expect(result.current.localDrives).toEqual([]);
    });

    it.each([false, true])("avoids Unknown after a sleep gap (elapsed clock advances: %s)", async (elapsedAdvances) => {
      const first = freshSnapshot();
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce({
          ...first,
          summary: { ...first.summary, severity: "unknown" },
          host_memory: { ...first.host_memory, availability: "stale", severity: "unknown", is_stale: true },
        })
        .mockImplementation(async () => freshSnapshot());
      const { result } = renderHook(() => useSystemHealthMonitoring(options));
      await act(async () => {});
      await advance(1_000);
      const elapsed = performance.now();
      const clock = vi.spyOn(performance, "now");
      if (elapsedAdvances) clock.mockReturnValue(elapsed + 300_000);
      vi.setSystemTime(Date.now() + 300_000);
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(result.current.severity).toBe("ok");
      expect(result.current.refreshing).toBe(true);
      expect(result.current.snapshot?.host_memory.is_stale).toBe(true);
      clock.mockRestore();
      if (elapsedAdvances) {
        const realElapsed = performance.now.bind(performance);
        vi.spyOn(performance, "now").mockImplementation(() => realElapsed() + 300_000);
      }
      await advance(3_000);
      expect(result.current.severity).toBe("ok");
      expect(result.current.refreshing).toBe(false);
    });

    it("refreshes before a current host sample can expire during normal operation", async () => {
      vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => {
        const snapshot = freshSnapshot();
        return { ...snapshot, host_memory: { ...snapshot.host_memory, age_seconds: 4 } };
      });
      const { result } = renderHook(() => useSystemHealthMonitoring(options));
      await act(async () => {});
      for (let second = 0; second < 20; second++) {
        await advance(1_000);
        expect(result.current.severity).toBe("ok");
      }
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(3);
    });

    it("queues a refresh after a wake-up request finds a poll in progress", async () => {
      let finish!: (value: HealthMonitoringSnapshot) => void;
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockImplementationOnce(async () => freshSnapshot())
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            })
        )
        .mockImplementation(async () => freshSnapshot());
      const { result } = renderHook(() => useSystemHealthMonitoring({ ...options, dialogOpen: true }));
      await act(async () => {});
      await advance(5_000);
      vi.setSystemTime(Date.now() + 60_000);
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(2);
      expect(result.current.refreshing).toBe(true);
      const beforeWake = freshSnapshot();
      await act(async () => {
        finish({
          ...beforeWake,
          host_memory: { ...beforeWake.host_memory, availability: "stale", severity: "unknown", is_stale: true },
        });
      });
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(3);
      expect(result.current.severity).toBe("ok");
      expect(result.current.refreshing).toBe(false);
    });

    it("keeps a temporary signature rejection retryable but reports a confirmed rejection", async () => {
      const rejected = { response: { status: 403, data: { code: "companion_auth_signature_mismatch" } } };
      vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => freshSnapshot());
      vi.mocked(companionService.getDrivesCapacity).mockRejectedValueOnce(rejected);
      const { result } = renderHook(() => useSystemHealthMonitoring({ ...options, dialogOpen: true }));
      await act(async () => {});
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(2);
      expect(result.current.severity).toBe("ok");
      vi.mocked(companionService.getDrivesCapacity).mockRejectedValue(rejected);
      await advance(5_000);
      expect(result.current.severity).toBe("unknown");
      expect(result.current.headline).toContain("Local Drives");
    });

    it("does not extend wake-up recovery while requests fail and resume events repeat", async () => {
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockImplementationOnce(async () => freshSnapshot())
        .mockRejectedValue(new Error("offline"));
      const { result } = renderHook(() => useSystemHealthMonitoring(options));
      await act(async () => {});
      vi.setSystemTime(Date.now() + 60_000);
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await advance(POLLING_RECOVERY_MS - 1_000);
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      expect(result.current.severity).toBe("ok");
      expect(result.current.refreshing).toBe(true);
      await advance(1_000);
      expect(result.current.severity).toBe("unknown");
      expect(result.current.refreshing).toBe(false);
    });

    it("discards a late snapshot after losing session access", async () => {
      let finish!: (value: HealthMonitoringSnapshot) => void;
      vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          })
      );
      const { result } = renderHook(() => useSystemHealthMonitoring(options));
      await act(async () => {});
      expect(result.current.visible).toBe(true);
      await act(async () => {
        authSession.clear();
        finish(freshSnapshot());
      });
      expect(result.current.visible).toBe(false);
      expect(result.current.snapshot).toBeNull();
    });
  });
});
