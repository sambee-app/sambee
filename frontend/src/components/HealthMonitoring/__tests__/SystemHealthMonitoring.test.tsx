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
import { createMockAuthToken } from "../../../test/fixtures/users";
import { requireTestValue, uninitializedTestCallback } from "../../../test/helpers/assertions";
import { renderWithStyles } from "../../../test/utils/renderWithStyles";
import { resolveHealthIndicatorColors } from "../../../theme/healthIndicatorColors";
import { resolveThemePalette } from "../../../theme/palette";
import { SambeeThemeProvider } from "../../../theme/ThemeContext";
import { getDefaultTheme } from "../../../theme/themes";
import type { HealthMonitoringClientPolicy, HealthMonitoringSnapshot, StorageMetric } from "../../../types";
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
import companionService, { hasStoredSecret } from "../../../services/companion";
import { companionSession } from "../../../services/companionSession";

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

  it.each([
    { severity: "unknown", checking: false },
    { severity: "warning", checking: false },
    { severity: "error", checking: false },
    { severity: "ok", checking: false },
    { severity: "unknown", checking: true },
  ] as const)("uses the expected toolbar background for $severity (checking: $checking)", ({ severity, checking }) => {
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
          systemHealth={{ visible: true, severity, checking, headline: "Health test", onOpen: vi.fn() }}
        />
      </ThemeProvider>
    );
    const button = screen.getByRole("button", { name: checking ? /^System health: Checking/ : /^System health:/ });
    if (severity === "ok" || checking) {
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

  it.each([
    { severity: "ok", checking: true, heading: "Checking", note: "Checking SMB storage." },
    { severity: "warning", checking: false, heading: "Needs attention", note: "Checking SMB storage." },
    { severity: "error", checking: false, heading: "Action needed", note: "Some SMB storage readings are unavailable." },
    { severity: "unknown", checking: false, heading: "Some checks are unavailable", note: "Some SMB storage readings are unavailable." },
  ] as const)("shows SMB coverage in all three health surfaces with $heading", async ({ severity, checking, heading, note }) => {
    const health = { ...baseHealth, severity, checking, headline: heading, smbCoverageNotes: [note], onOpen: vi.fn() };
    const options = { wrapper: SambeeThemeProvider };
    const desktop = renderWithStyles(
      <DesktopToolbarActions onOpenHelp={vi.fn()} onOpenDocumentation={vi.fn()} onOpenSettings={vi.fn()} systemHealth={health} />,
      options
    );
    await act(async () => {});
    const toolbarButton = screen.getByRole("button", { name: /^System health:/ });
    await userEvent.hover(toolbarButton);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(note);
    if (checking) expect(toolbarButton).toHaveAccessibleName(/System health: Checking/);
    desktop.unmount();

    const mobile = renderWithStyles(
      <HamburgerMenu
        open
        onClose={vi.fn()}
        connections={[]}
        selectedConnectionId=""
        onConnectionChange={vi.fn()}
        onNavigateToRoot={vi.fn()}
        onOpenDocumentation={vi.fn()}
        onOpenSettings={vi.fn()}
        onLogout={vi.fn()}
        systemHealth={health}
      />,
      options
    );
    await act(async () => {});
    const mobileButton = screen.getByRole("button", { name: /^System health:/ });
    expect(mobileButton).toHaveTextContent(note);
    expect(within(mobileButton).getByText(new RegExp(note.replace(/\.$/, "")))).toBeVisible();
    mobile.unmount();

    renderWithStyles(<SystemHealthDialog open onClose={vi.fn()} health={health} />, options);
    await act(async () => {});
    const summary = screen.getByTestId("system-health-summary-surface");
    expect(within(summary).getByText(heading)).toBeVisible();
    expect(within(summary).getByText(note)).toBeVisible();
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
        activeConnectionIds: [],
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
      activeConnectionIds: ["conn-1"],
      dialogOpen: false,
      companionStatus: "paired" as const,
      companionLifecycleStatus: null,
    };
    const optionsWithoutSmb: typeof options = { ...options, activeConnectionIds: [] };

    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      vi.mocked(hasStoredSecret).mockReturnValue(true);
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
      companionSession.clearPairing();
      authSession.clear();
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

    const deferred = <T,>() => {
      let resolve: (value: T) => void = uninitializedTestCallback;
      let reject: (error: unknown) => void = uninitializedTestCallback;
      const promise = new Promise<T>((accept, fail) => {
        resolve = accept;
        reject = fail;
      });
      return { promise, resolve, reject };
    };

    const freshSnapshot = (ids: readonly string[] = options.activeConnectionIds): HealthMonitoringSnapshot => {
      const sample = <T,>(metric: T) => ({ ...metric, sampled_at: new Date().toISOString(), age_seconds: 0 });
      return {
        ...baseSnapshot,
        host_memory: sample(baseSnapshot.host_memory),
        system_load: sample(baseSnapshot.system_load),
        container_memory: sample(baseSnapshot.container_memory),
        application_storage: baseSnapshot.application_storage.map((metric) => sample({ ...metric, severity: "ok" })),
        smb_storage: ids.map((id) =>
          sample<StorageMetric>({
            ...requireTestValue(baseSnapshot.smb_storage[0]),
            id: `storage-${id}`,
            connection_id: id,
            label: id,
            severity: "ok",
          })
        ),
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

    it.each(["before", "after"] as const)(
      "shows Checking while first capacity is pending when pairing is confirmed %s the first backend snapshot",
      async (pairing) => {
        const backend = deferred<HealthMonitoringSnapshot>();
        const capacity = deferred<ReturnType<typeof healthyCapacity>>();
        vi.mocked(api.getHealthMonitoringSnapshot).mockReturnValue(backend.promise);
        vi.mocked(companionService.getDrivesCapacity).mockReturnValue(capacity.promise);
        const { result, rerender } = renderHook(useSystemHealthMonitoring, {
          initialProps: { ...options, companionStatus: "detecting" },
        });
        await act(async () => {});
        expect(result.current.visible).toBe(true);
        expect(companionService.getDrivesCapacity).not.toHaveBeenCalled();
        if (pairing === "after") {
          await act(async () => backend.resolve(freshSnapshot()));
          expect(result.current).toMatchObject({ severity: "ok", checking: false });
        }

        await act(async () => rerender(options));
        if (pairing === "before") await act(async () => backend.resolve(freshSnapshot()));
        expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(1);
        await advance(500);
        expect(result.current).toMatchObject({
          severity: "unknown",
          checking: true,
          headline: "Checking",
          localDrives: [{ availability: "collecting" }],
        });

        const reading = pairing === "before" ? healthyCapacity() : { ...healthyCapacity(), items: [] };
        await act(async () => capacity.resolve(reading));
        expect(result.current).toMatchObject({ severity: "ok", checking: false });
        expect(result.current.localDrives.map(({ label }) => label)).toEqual(reading.items.map(({ name }) => name));
      }
    );

    it("does not start capacity or its first-check window before monitoring access is granted", async () => {
      const policy = deferred<HealthMonitoringClientPolicy>();
      const capacity = deferred<ReturnType<typeof healthyCapacity>>();
      vi.mocked(api.getHealthMonitoringClientPolicy).mockReturnValue(policy.promise);
      vi.mocked(api.getHealthMonitoringSnapshot).mockResolvedValue(freshSnapshot());
      vi.mocked(companionService.getDrivesCapacity).mockReturnValue(capacity.promise);
      const { result } = renderHook(useSystemHealthMonitoring, { initialProps: options });
      await advance(500);
      expect(result.current.visible).toBe(false);
      expect(companionService.getDrivesCapacity).not.toHaveBeenCalled();

      await act(async () => policy.resolve(permittedPolicy));
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(1);
      expect(result.current).toMatchObject({ visible: true, checking: true, localDrives: [{ availability: "collecting" }] });
      await act(async () => capacity.resolve(healthyCapacity()));
      expect(result.current).toMatchObject({ severity: "ok", checking: false });
    });

    it("expires backend and local startup checking separately during a policy recheck", async () => {
      const policyRecheck = deferred<HealthMonitoringClientPolicy>();
      const backend = deferred<HealthMonitoringSnapshot>();
      const capacity = vi.mocked(companionService.getDrivesCapacity).mockImplementation(() => new Promise(() => undefined));
      vi.mocked(api.getHealthMonitoringClientPolicy).mockResolvedValueOnce(permittedPolicy).mockReturnValueOnce(policyRecheck.promise);
      vi.mocked(api.getHealthMonitoringSnapshot).mockReturnValue(backend.promise);
      const { result, rerender } = renderHook(useSystemHealthMonitoring, {
        initialProps: { ...options, companionStatus: "detecting" },
      });
      await act(async () => {});
      await advance(2_000);
      await act(async () => rerender(options));
      await advance(7_500);
      expect(capacity).not.toHaveBeenCalled();
      expect(result.current).toMatchObject({ checking: true, localDrives: [{ availability: "collecting" }] });
      await act(async () => policyRecheck.resolve(permittedPolicy));
      expect(capacity).toHaveBeenCalledTimes(1);

      await advance(5_499);
      expect(result.current).toMatchObject({ checking: true, smbCoverageNotes: ["Checking SMB storage."] });
      await advance(1);
      expect(result.current).toMatchObject({
        severity: "unknown",
        checking: false,
        snapshot: null,
        smbCoverageNotes: ["Some SMB storage readings are unavailable."],
        localDrives: [{ availability: "collecting" }],
      });

      await advance(1_000);
      await act(async () => backend.resolve(freshSnapshot()));
      expect(result.current).toMatchObject({ checking: true, snapshot: { summary: { severity: "ok" } } });
      await advance(999);
      expect(result.current.checking).toBe(true);
      await advance(1);
      expect(result.current).toMatchObject({
        severity: "unknown",
        checking: false,
        localDrives: [{ availability: "unavailable" }],
        retryNotes: [],
      });
      expect(capacity.mock.calls[0]?.[0]?.signal?.aborted).toBe(false);
    });

    it.each(["failure", "timeout"] as const)("ends the first local check on %s and does not restart it on retry", async (outcome) => {
      const first = deferred<ReturnType<typeof healthyCapacity>>();
      const retry = deferred<ReturnType<typeof healthyCapacity>>();
      vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => freshSnapshot());
      const capacity = vi.mocked(companionService.getDrivesCapacity).mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
      const { result, rerender } = renderHook(useSystemHealthMonitoring, {
        initialProps: { ...options, companionStatus: "detecting" },
      });
      await act(async () => {});
      await act(async () => rerender(options));
      expect(result.current.checking).toBe(true);
      if (outcome === "failure") await act(async () => first.reject(new Error("Companion unavailable")));
      else await advance(HEALTH_REQUEST_TIMEOUT_MS);
      const unavailable = { severity: "unknown", checking: false, localDrives: [{ availability: "unavailable" }] };
      expect(result.current).toMatchObject(unavailable);
      expect(result.current.retryNotes).toHaveLength(1);

      await advance(2_000);
      expect(capacity).toHaveBeenCalledTimes(2);
      expect(result.current).toMatchObject(unavailable);
      await act(async () => retry.resolve(healthyCapacity()));
      expect(result.current).toMatchObject({ severity: "ok", checking: false, retryNotes: [] });
    });

    it.each(["warning", "error", "denied"] as const)("keeps an SMB %s visible while first local capacity is pending", async (outcome) => {
      const snapshot = freshSnapshot();
      const share = requireTestValue(snapshot.smb_storage[0]);
      if (outcome === "denied") share.availability = "permission_denied";
      else share.severity = outcome;
      vi.mocked(api.getHealthMonitoringSnapshot).mockResolvedValue(snapshot);
      vi.mocked(companionService.getDrivesCapacity).mockImplementation(() => new Promise(() => undefined));
      const { result, rerender } = renderHook(useSystemHealthMonitoring, {
        initialProps: { ...options, companionStatus: "detecting" },
      });
      await act(async () => {});
      const severity = outcome === "denied" ? "unknown" : outcome;
      expect(result.current).toMatchObject({ severity, checking: false });

      await act(async () => rerender(options));
      expect(result.current).toMatchObject({ severity, checking: false, localDrives: [{ availability: "collecting" }] });
    });

    it.each(["pairing", "account"] as const)(
      "starts a fresh local check after a %s change and ignores the canceled result",
      async (change) => {
        const original = deferred<ReturnType<typeof healthyCapacity>>();
        const replacement = deferred<ReturnType<typeof healthyCapacity>>();
        const capacity = vi
          .mocked(companionService.getDrivesCapacity)
          .mockReturnValueOnce(original.promise)
          .mockReturnValueOnce(replacement.promise);
        vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => freshSnapshot());
        if (change === "pairing") companionSession.storeSecret("original-test-secret");
        else authSession.setAuthenticated(createMockAuthToken({ user_id: "original-test-user" }), false);
        const { result } = renderHook(useSystemHealthMonitoring, { initialProps: options });
        await act(async () => {});
        expect(result.current.checking).toBe(true);
        const replacementPolicy = deferred<HealthMonitoringClientPolicy>();
        if (change === "pairing") vi.mocked(api.getHealthMonitoringClientPolicy).mockReturnValueOnce(replacementPolicy.promise);
        await advance(change === "pairing" ? 7_000 : 7_500);
        await act(async () => {
          if (change === "pairing") companionSession.storeSecret("replacement-test-secret");
          else authSession.setAuthenticated(createMockAuthToken({ user_id: "replacement-test-user" }), false);
        });
        if (change === "pairing") {
          await advance(500);
          await act(async () => replacementPolicy.resolve(permittedPolicy));
        }
        expect(capacity).toHaveBeenCalledTimes(2);
        expect(result.current).toMatchObject({
          visible: true,
          refreshing: false,
          checking: true,
          localDrives: [{ availability: "collecting" }],
        });

        const oldError = healthyCapacity();
        requireTestValue(oldError.items[0]).available_bytes = 0;
        await act(async () => original.resolve(oldError));
        await advance(7_500);
        expect(result.current).toMatchObject({ severity: "unknown", checking: true, localDrives: [{ availability: "collecting" }] });
        await act(async () => replacement.resolve(healthyCapacity()));
        expect(result.current).toMatchObject({ severity: "ok", checking: false, localDrives: [{ severity: "ok" }] });
      }
    );

    it.each(["before", "after"] as const)(
      "starts the local deadline only when paired and visible (tab hidden %s pairing)",
      async (hidden) => {
        const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
        const capacity = deferred<ReturnType<typeof healthyCapacity>>();
        vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => freshSnapshot());
        const requestCapacity = vi.mocked(companionService.getDrivesCapacity).mockReturnValue(capacity.promise);
        const { result, rerender } = renderHook(useSystemHealthMonitoring, {
          initialProps: { ...options, companionStatus: "detecting" },
        });
        await act(async () => {});
        if (hidden === "after") {
          vi.mocked(api.getHealthMonitoringClientPolicy).mockImplementationOnce(() => new Promise(() => undefined));
          await act(async () => rerender(options));
          expect(result.current.checking).toBe(true);
        }
        await act(async () => {
          visibility.mockReturnValue("hidden");
          document.dispatchEvent(new Event("visibilitychange"));
          if (hidden === "before") rerender(options);
        });
        await advance(20_000);
        expect(requestCapacity).not.toHaveBeenCalled();
        const returnPolicy = hidden === "before" ? deferred<HealthMonitoringClientPolicy>() : null;
        if (returnPolicy) vi.mocked(api.getHealthMonitoringClientPolicy).mockReturnValueOnce(returnPolicy.promise);
        await act(async () => {
          visibility.mockReturnValue("visible");
          document.dispatchEvent(new Event("visibilitychange"));
        });
        if (returnPolicy) {
          await advance(7_500);
          expect(requestCapacity).not.toHaveBeenCalled();
          await act(async () => returnPolicy.resolve(permittedPolicy));
        }
        expect(requestCapacity).toHaveBeenCalledTimes(1);
        const checking = hidden === "before";
        expect(result.current).toMatchObject({
          severity: "unknown",
          checking,
          localDrives: [{ availability: checking ? "collecting" : "unavailable" }],
        });
        if (checking) {
          await advance(7_499);
          expect(result.current).toMatchObject({ checking: true, localDrives: [{ availability: "collecting" }] });
          await advance(1);
          expect(result.current).toMatchObject({
            severity: "unknown",
            checking: false,
            localDrives: [{ availability: "unavailable" }],
          });
          expect(requestCapacity.mock.calls[0]?.[0]?.signal?.aborted).toBe(false);
        }
        await act(async () => capacity.resolve(healthyCapacity()));
        expect(result.current).toMatchObject({ severity: "ok", checking: false });
      }
    );

    it.each([
      { phase: "startup", first: "backend" },
      { phase: "startup", first: "Companion" },
      { phase: "policy renewal", first: "backend" },
      { phase: "policy renewal", first: "Companion" },
    ])("keeps Checking without an OK badge when $first responds first during $phase", async ({ phase, first }) => {
      const backend = deferred<HealthMonitoringSnapshot>();
      const capacity = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      const delayReadings = () => {
        vi.mocked(api.getHealthMonitoringSnapshot).mockReturnValueOnce(backend.promise);
        vi.mocked(companionService.getDrivesCapacity).mockReturnValueOnce(capacity.promise);
      };
      if (phase === "startup") delayReadings();
      else vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => freshSnapshot());
      const { result } = renderHook(useSystemHealthMonitoring, { initialProps: options });
      await act(async () => {});

      if (phase === "policy renewal") {
        expect(result.current.severity).toBe("ok");
        visibility.mockReturnValue("hidden");
        await advance(120_000);
        delayReadings();
        visibility.mockReturnValue("visible");
        await act(async () => document.dispatchEvent(new Event("visibilitychange")));
      }

      expect(result.current).toMatchObject({ severity: "unknown", checking: true, snapshot: null });
      await act(async () => {
        if (first === "backend") backend.resolve(freshSnapshot());
        else capacity.resolve(healthyCapacity());
      });
      expect(result.current).toMatchObject({ severity: "unknown", checking: true, headline: "Checking" });

      await act(async () => {
        if (first === "backend") capacity.resolve(healthyCapacity());
        else backend.resolve(freshSnapshot());
      });
      expect(result.current).toMatchObject({ severity: "ok", checking: false });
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

    it("rechecks unsupported capacity only when the dialog opens and keeps the prompt until success", async () => {
      vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async (ids) => freshSnapshot(ids));
      const unsupported = { response: { status: 404, data: { detail: "Not Found" } } };
      vi.mocked(companionService.getDrivesCapacity)
        .mockRejectedValueOnce(unsupported)
        .mockRejectedValueOnce(unsupported)
        .mockImplementation(async () => healthyCapacity());
      const { result, rerender } = renderHook(useSystemHealthMonitoring, {
        initialProps: optionsWithoutSmb,
      });
      await act(async () => {});
      expect(result.current.companionUpdateRequired).toBe(true);
      expect(result.current.localDrives[0]?.id).toBe("companion-update-required");

      await act(async () => rerender(options));
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(1);

      await act(async () => rerender({ ...options, dialogOpen: true }));
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(2);
      await advance(15_000);
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(2);
      expect(result.current.companionUpdateRequired).toBe(true);

      await act(async () => rerender(options));
      await act(async () => rerender({ ...options, dialogOpen: true }));
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(3);
      expect(result.current.companionUpdateRequired).toBe(false);
      expect(result.current.severity).toBe("ok");
      expect(result.current.localDrives[0]?.label).toBe("System");
    });

    it.each(["drive-list change", "wake"] as const)("continues a dialog's unsupported-capacity recheck after %s", async (reason) => {
      const drive = { driveId: "c", name: "System", path: "" };
      companionSession.setState("paired", [drive]);
      vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => freshSnapshot());
      const firstRecheck = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
      const replacement = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
      const capacity = vi
        .mocked(companionService.getDrivesCapacity)
        .mockRejectedValueOnce({ response: { status: 404, data: { detail: "Not Found" } } })
        .mockReturnValueOnce(firstRecheck.promise)
        .mockReturnValueOnce(replacement.promise);
      const { result, rerender } = renderHook(useSystemHealthMonitoring, { initialProps: options });
      await act(async () => {});
      expect(result.current.companionUpdateRequired).toBe(true);

      await act(async () => rerender({ ...options, dialogOpen: true }));
      const firstSignal = requireTestValue(capacity.mock.calls[1]?.[0]?.signal);
      if (reason === "drive-list change") {
        await act(async () => companionSession.setState("paired", [{ ...drive, name: "Renamed" }]));
        expect(firstSignal.aborted).toBe(true);
      } else {
        vi.setSystemTime(Date.now() + 60_000);
        await act(async () => window.dispatchEvent(new Event("focus")));
        await act(async () => firstRecheck.resolve(healthyCapacity()));
      }
      expect(capacity).toHaveBeenCalledTimes(3);
      expect(result.current.companionUpdateRequired).toBe(true);

      await act(async () => replacement.resolve(healthyCapacity()));
      expect(result.current).toMatchObject({ companionUpdateRequired: false, severity: "ok" });
    });

    it.each(["unsupported", "timeout"] as const)(
      "rechecks capacity after reopening the dialog during an earlier check (%s)",
      async (outcome) => {
        vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async (ids) => freshSnapshot(ids));
        const unsupported = { response: { status: 404, data: { detail: "Not Found" } } };
        const firstRecheck = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
        const secondRecheck = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
        const capacity = vi
          .mocked(companionService.getDrivesCapacity)
          .mockRejectedValueOnce(unsupported)
          .mockReturnValueOnce(firstRecheck.promise)
          .mockReturnValueOnce(secondRecheck.promise);
        const { result, rerender } = renderHook(useSystemHealthMonitoring, { initialProps: optionsWithoutSmb });
        await act(async () => {});
        expect(result.current.companionUpdateRequired).toBe(true);

        const open = { ...optionsWithoutSmb, dialogOpen: true };
        await act(async () => rerender(open));
        await act(async () => rerender(optionsWithoutSmb));
        await act(async () => rerender(open));
        expect(capacity).toHaveBeenCalledTimes(2);

        if (outcome === "timeout") await advance(HEALTH_REQUEST_TIMEOUT_MS);
        else await act(async () => firstRecheck.reject(unsupported));
        expect(capacity).toHaveBeenCalledTimes(3);
        expect(result.current.companionUpdateRequired).toBe(true);

        await act(async () => secondRecheck.resolve(healthyCapacity()));
        expect(result.current).toMatchObject({ companionUpdateRequired: false, severity: "ok" });
      }
    );

    it("keeps server and Companion readings while SMB and local tabs switch with 500 ms snapshot delays", async () => {
      vi.mocked(api.getHealthMonitoringSnapshot).mockImplementationOnce(async (ids) => freshSnapshot(ids));
      vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(
        (ids) => new Promise((resolve) => setTimeout(() => resolve(freshSnapshot(ids)), 500))
      );
      vi.mocked(companionService.getDrivesCapacity).mockImplementation(async () => healthyCapacity());
      const { result, rerender } = renderHook(useSystemHealthMonitoring, { initialProps: options });
      await act(async () => {});
      expect(result.current).toMatchObject({ severity: "ok", checking: false });

      await act(async () => rerender({ ...options, activeConnectionIds: ["local-drive:root"] }));
      expect(result.current).toMatchObject({ severity: "ok", checking: false, snapshot: { smb_storage: [] } });
      await advance(500);
      await act(async () => rerender(options));
      expect(result.current).toMatchObject({
        severity: "ok",
        checking: true,
        incompleteCoverage: true,
        smbCoverageNotes: ["Checking SMB storage."],
        snapshot: { host_memory: { severity: "ok" }, application_storage: [{ severity: "ok" }], smb_storage: [] },
        localDrives: [{ label: "System", severity: "ok" }],
      });
      await advance(499);
      expect(result.current.checking).toBe(true);
      await advance(1);
      expect(result.current).toMatchObject({ severity: "ok", checking: false, snapshot: { smb_storage: [{ connection_id: "conn-1" }] } });
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(1);
      expect(companionService.getDrivesCapacity).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.getHealthMonitoringSnapshot).mock.calls.map(([ids]) => ids)).toEqual([["conn-1"], [], ["conn-1"]]);
    });

    it("queues only the latest SMB set and does not accept values after leaving and returning to the same set", async () => {
      const old = deferred<HealthMonitoringSnapshot>();
      const latest = deferred<HealthMonitoringSnapshot>();
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockImplementationOnce(async (ids) => freshSnapshot(ids))
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(latest.promise);
      const initialProps = { ...options, activeConnectionIds: ["a", "b"] };
      const { result, rerender } = renderHook(useSystemHealthMonitoring, { initialProps });
      await act(async () => {});
      await act(async () => rerender({ ...options, activeConnectionIds: ["b", "a", "a"] }));
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(1);

      await advance(13_000);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(2);
      for (const ids of [["b", "c"], ["b"], ["b", "d"], ["a", "b"]]) {
        await act(async () => rerender({ ...options, activeConnectionIds: ids }));
        expect(result.current.snapshot?.smb_storage.map((row) => row.connection_id)).toEqual(["b"]);
        expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(2);
      }
      expect(result.current.checking).toBe(true);
      const oldResponse = freshSnapshot(["a", "b", "unrequested"]);
      oldResponse.host_memory.used_percent = 30;
      oldResponse.smb_storage = oldResponse.smb_storage.map((row) => ({ ...row, label: `Old ${row.label}`, severity: "error" }));
      await act(async () => old.resolve(oldResponse));

      expect(vi.mocked(api.getHealthMonitoringSnapshot).mock.calls.map(([ids]) => ids)).toEqual([
        ["a", "b"],
        ["a", "b"],
        ["a", "b"],
      ]);
      expect(result.current.snapshot?.host_memory.used_percent).toBe(30);
      expect(result.current.snapshot?.smb_storage.map((row) => row.label)).toEqual(["b"]);
      expect(result.current).toMatchObject({ severity: "ok", checking: true });

      await act(async () => latest.resolve(freshSnapshot(["a", "b", "unrequested"])));
      expect(result.current.checking).toBe(false);
      expect(result.current.snapshot?.smb_storage.map((row) => row.connection_id)).toEqual(["a", "b"]);
    });

    it.each(["omitted", "denied"] as const)("drops B immediately when a superseded request reports it as %s", async (outcome) => {
      const old = deferred<HealthMonitoringSnapshot>();
      const latest = deferred<HealthMonitoringSnapshot>();
      const warning = freshSnapshot(["a", "b"]);
      requireTestValue(warning.smb_storage[1]).severity = "warning";
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockResolvedValueOnce(warning)
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(latest.promise);
      const { result, rerender } = renderHook(useSystemHealthMonitoring, { initialProps: { ...options, activeConnectionIds: ["a", "b"] } });
      await act(async () => {});
      await advance(13_000);
      await act(async () => rerender({ ...options, activeConnectionIds: ["b", "c"] }));
      expect(result.current.severity).toBe("warning");
      const response = freshSnapshot(outcome === "omitted" ? ["a"] : ["a", "b"]);
      if (outcome === "denied") {
        const share = requireTestValue(response.smb_storage[1]);
        share.availability = "permission_denied";
        share.label = "Superseded label";
      }
      await act(async () => old.resolve(response));
      expect(result.current).toMatchObject({
        severity: "unknown",
        checking: false,
        smbCoverageNotes: ["Checking SMB storage.", "Some SMB storage readings are unavailable."],
        snapshot: { smb_storage: [] },
        retryNotes: [],
      });
      await advance(HEALTH_REQUEST_TIMEOUT_MS);
      expect(result.current).toMatchObject({
        severity: "unknown",
        checking: false,
        smbCoverageNotes: ["Some SMB storage readings are unavailable."],
        snapshot: { smb_storage: [] },
      });
    });

    it.each(["failure", "timeout"] as const)("ends a new SMB check on %s within the startup window", async (outcome) => {
      const request = deferred<HealthMonitoringSnapshot>();
      vi.mocked(api.getHealthMonitoringSnapshot).mockResolvedValueOnce(freshSnapshot([])).mockReturnValueOnce(request.promise);
      const { result, rerender } = renderHook(useSystemHealthMonitoring, { initialProps: optionsWithoutSmb });
      await act(async () => {});
      expect(result.current.checking).toBe(false);
      await act(async () => rerender(options));
      expect(result.current.checking).toBe(true);
      if (outcome === "failure") await act(async () => request.reject(new Error("network")));
      else await advance(HEALTH_REQUEST_TIMEOUT_MS);
      expect(result.current).toMatchObject({
        severity: "unknown",
        checking: false,
        incompleteCoverage: true,
        snapshot: { host_memory: { severity: "ok" }, smb_storage: [] },
        smbCoverageNotes: ["Some SMB storage readings are unavailable."],
      });
    });

    it("caps startup checking at 15 seconds even when a wake refresh is still in progress", async () => {
      const beforeWake = deferred<HealthMonitoringSnapshot>();
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockReturnValueOnce(beforeWake.promise)
        .mockImplementation(() => new Promise(() => undefined));
      const { result } = renderHook(useSystemHealthMonitoring, { initialProps: options });
      await act(async () => {});
      expect(result.current.checking).toBe(true);
      await advance(7_500);
      vi.setSystemTime(Date.now() + 60_000);
      await act(async () => beforeWake.resolve(freshSnapshot()));
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(2);
      await advance(7_499);
      expect(result.current.checking).toBe(true);
      await advance(1);
      expect(result.current).toMatchObject({
        checking: false,
        severity: "unknown",
        smbCoverageNotes: ["Some SMB storage readings are unavailable."],
      });
    });

    it.each(["omitted", "permission_denied", "collecting"] as const)(
      "shows a current %s share as missing without startup checking",
      async (outcome) => {
        const response = freshSnapshot(outcome === "omitted" ? [] : options.activeConnectionIds);
        if (outcome !== "omitted") {
          const share = requireTestValue(response.smb_storage[0]);
          share.availability = outcome;
          share.label = "New share label";
          share.severity = outcome === "collecting" ? "unknown" : "error";
        }
        vi.mocked(api.getHealthMonitoringSnapshot).mockResolvedValue(response);
        const { result } = renderHook(useSystemHealthMonitoring, { initialProps: options });
        await act(async () => {});
        expect(result.current).toMatchObject({
          severity: "unknown",
          checking: false,
          incompleteCoverage: true,
          smbCoverageNotes: ["Some SMB storage readings are unavailable."],
        });

        if (outcome === "permission_denied") {
          expect(result.current.snapshot?.smb_storage).toMatchObject([
            {
              label: "New share label",
              availability: outcome,
              severity: "unknown",
              available_bytes: null,
              total_bytes: null,
              actual_free_bytes: null,
              available_percent: null,
              sampled_at: null,
            },
          ]);
          renderWithStyles(<SystemHealthDialog open onClose={vi.fn()} health={result.current} />, { wrapper: SambeeThemeProvider });
          const row = screen.getByRole("button", { name: /New share label/ });
          expect(within(row).getByText("Permission denied")).toBeVisible();
          fireEvent.click(row);
          expect(screen.queryByText(/450|120|18 GiB|4% free/)).not.toBeInTheDocument();
        } else if (outcome === "omitted") {
          expect(result.current.snapshot?.smb_storage).toEqual([]);
        } else {
          expect(result.current.snapshot?.smb_storage).toMatchObject([{ availability: "collecting" }]);
        }
        await advance(2_000);
        expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(outcome === "collecting" ? 2 : 1);
        expect(result.current.retryNotes).toHaveLength(outcome === "collecting" ? 1 : 0);
      }
    );

    it("recounts warnings and drops SMB-only retry notes, backoff, and timestamps from the previous scope", async () => {
      const next = deferred<HealthMonitoringSnapshot>();
      const warning = (ids: string[], collectingId?: string) => {
        const current = freshSnapshot(ids);
        for (const item of current.smb_storage) {
          item.severity = item.connection_id === collectingId ? "unknown" : "warning";
          if (item.connection_id === collectingId) item.availability = "collecting";
          if (item.connection_id === "a") item.sampled_at = "2099-01-01T00:00:00Z";
        }
        return current;
      };
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockResolvedValueOnce(warning(["a", "b"]))
        .mockImplementationOnce(async () => warning(["a", "b"], "a"))
        .mockImplementationOnce(async () => warning(["a", "b"], "a"))
        .mockReturnValueOnce(next.promise)
        .mockImplementation(async (ids) => warning([...ids]));
      const { result, rerender } = renderHook(useSystemHealthMonitoring, { initialProps: { ...options, activeConnectionIds: ["a", "b"] } });
      await act(async () => {});
      await advance(15_000);
      expect(result.current).toMatchObject({
        severity: "warning",
        headline: "2 storage volumes have low free space.",
        lastUpdatedAt: "2099-01-01T00:00:00Z",
        retryNotes: [expect.stringContaining("Sambee will retry")],
      });
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(3);

      await act(async () => rerender({ ...options, activeConnectionIds: ["b"] }));
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(4);
      expect(result.current).toMatchObject({ severity: "warning", headline: "One storage volume has low free space.", retryNotes: [] });
      expect(result.current.lastUpdatedAt).not.toBe("2099-01-01T00:00:00Z");

      await act(async () => next.resolve(warning(["b"], "b")));
      expect(result.current).toMatchObject({
        severity: "warning",
        retryNotes: [expect.stringContaining("Sambee will retry")],
      });
      await advance(2_000);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(5);
    });

    it("keeps the retry note for an unchanged SMB share with a retained reading until its check succeeds", async () => {
      const next = deferred<HealthMonitoringSnapshot>();
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockResolvedValueOnce(freshSnapshot(["a", "b"]))
        .mockImplementationOnce(async () => {
          const snapshot = freshSnapshot(["a", "b"]);
          const share = requireTestValue(snapshot.smb_storage[1]);
          share.availability = "collecting";
          share.severity = "unknown";
          return snapshot;
        })
        .mockReturnValueOnce(next.promise);
      const { result, rerender } = renderHook(useSystemHealthMonitoring, {
        initialProps: { ...options, activeConnectionIds: ["a", "b"] },
      });
      await act(async () => {});
      await advance(13_000);
      expect(result.current.retryNotes).toEqual([expect.stringContaining("Sambee will retry")]);

      await act(async () => rerender({ ...options, activeConnectionIds: ["b", "c"] }));
      expect(result.current).toMatchObject({
        checking: true,
        severity: "ok",
        retryNotes: [expect.stringContaining("Sambee will retry")],
        snapshot: { smb_storage: [{ connection_id: "b", availability: "available" }] },
      });
      await act(async () => next.resolve(freshSnapshot(["b", "c"])));
      expect(result.current).toMatchObject({ checking: false, severity: "ok", retryNotes: [] });
    });

    it.each(["server metric", "request"] as const)("keeps the backend-wide %s retry schedule after an SMB scope change", async (source) => {
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockImplementationOnce(async (ids) => freshSnapshot(ids))
        .mockImplementation(async (ids) => {
          if (source === "request") throw new Error("network");
          const response = freshSnapshot(ids);
          return { ...response, host_memory: { ...response.host_memory, availability: "collecting", severity: "unknown" } };
        });
      const { result, rerender } = renderHook(useSystemHealthMonitoring, { initialProps: options });
      await act(async () => {});
      await advance(15_000);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(3);
      await act(async () => rerender({ ...options, activeConnectionIds: ["other"] }));
      expect(result.current.retryNotes).toEqual([expect.stringContaining("Sambee will retry")]);
      expect(result.current.smbCoverageNotes).toEqual(["Checking SMB storage."]);
      await advance(3_999);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(3);
      await advance(1);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(4);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenLastCalledWith(["other"], { signal: expect.any(AbortSignal) });
    });

    it("detects wake on a scope change even when the previous status was Unknown and the elapsed clock paused", async () => {
      const backend = deferred<HealthMonitoringSnapshot>();
      const capacity = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockResolvedValueOnce(freshSnapshot(["a"]))
        .mockReturnValueOnce(backend.promise);
      vi.mocked(companionService.getDrivesCapacity).mockResolvedValueOnce(healthyCapacity()).mockReturnValueOnce(capacity.promise);
      const { result, rerender } = renderHook(useSystemHealthMonitoring, { initialProps: { ...options, activeConnectionIds: ["a", "b"] } });
      await act(async () => {});
      expect(result.current.severity).toBe("unknown");
      const elapsed = performance.now();
      vi.setSystemTime(Date.now() + 60_000);
      expect(performance.now()).toBe(elapsed);

      await act(async () => rerender({ ...options, activeConnectionIds: ["a"] }));
      expect(result.current).toMatchObject({
        severity: "unknown",
        refreshing: true,
        snapshot: {
          host_memory: { is_stale: true },
          smb_storage: [{ connection_id: "a", is_stale: true }],
        },
        localDrives: [{ label: "System", is_stale: true }],
      });
      await act(async () => {
        backend.resolve(freshSnapshot(["a"]));
        capacity.resolve(healthyCapacity());
      });
      expect(result.current).toMatchObject({ severity: "ok", refreshing: false });
    });

    it("never restores the wake badge after A to B to A or publishes a reading dispatched before either wake gap", async () => {
      const preWake = deferred<HealthMonitoringSnapshot>();
      const firstWake = deferred<HealthMonitoringSnapshot>();
      const secondWake = deferred<HealthMonitoringSnapshot>();
      const preWakeCapacity = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
      const postWakeCapacity = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockResolvedValueOnce(freshSnapshot())
        .mockReturnValueOnce(preWake.promise)
        .mockReturnValueOnce(firstWake.promise)
        .mockReturnValueOnce(secondWake.promise);
      vi.mocked(companionService.getDrivesCapacity)
        .mockResolvedValueOnce(healthyCapacity())
        .mockReturnValueOnce(preWakeCapacity.promise)
        .mockReturnValueOnce(postWakeCapacity.promise)
        .mockImplementation(async () => healthyCapacity());
      const initialProps = { ...options, dialogOpen: true };
      const { result, rerender } = renderHook(useSystemHealthMonitoring, { initialProps });
      await act(async () => {});
      await advance(5_000);
      vi.setSystemTime(Date.now() + 60_000);
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(result.current).toMatchObject({ severity: "ok", refreshing: true });

      await act(async () => rerender({ ...initialProps, activeConnectionIds: ["b"] }));
      await act(async () => rerender(initialProps));
      expect(result.current).toMatchObject({ severity: "unknown", refreshing: true });
      await act(async () => {
        preWake.resolve(freshSnapshot());
        preWakeCapacity.resolve(healthyCapacity());
      });
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(3);
      expect(result.current).toMatchObject({
        severity: "unknown",
        refreshing: true,
        snapshot: { host_memory: { is_stale: true }, smb_storage: [] },
        smbCoverageNotes: ["Checking SMB storage."],
        localDrives: [{ label: "System", is_stale: true }],
      });

      vi.setSystemTime(Date.now() + 60_000);
      await act(async () => {
        firstWake.resolve(freshSnapshot());
        postWakeCapacity.resolve(healthyCapacity());
      });
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(4);
      expect(result.current).toMatchObject({ severity: "unknown", refreshing: true, snapshot: { host_memory: { is_stale: true } } });
      await act(async () => secondWake.resolve(freshSnapshot()));
      expect(result.current).toMatchObject({ severity: "ok", refreshing: false });
    });

    it.each(["omitted", "permission_denied", 401, 403] as const)("honors %s access loss from a pre-wake snapshot", async (outcome) => {
      const preWake = deferred<HealthMonitoringSnapshot>();
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockResolvedValueOnce(freshSnapshot())
        .mockReturnValueOnce(preWake.promise)
        .mockImplementation(() => new Promise(() => undefined));
      const { result, rerender } = renderHook(useSystemHealthMonitoring, { initialProps: { ...options, dialogOpen: true } });
      await act(async () => {});
      await advance(5_000);
      vi.setSystemTime(Date.now() + 60_000);
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(result.current.severity).toBe("ok");

      if (typeof outcome === "number") {
        await act(async () => rerender({ ...options, dialogOpen: true, activeConnectionIds: ["other"] }));
        await act(async () => preWake.reject({ response: { status: outcome } }));
        expect(result.current).toMatchObject({ visible: false, snapshot: null });
      } else {
        const response = freshSnapshot(outcome === "omitted" ? [] : options.activeConnectionIds);
        if (outcome === "permission_denied") requireTestValue(response.smb_storage[0]).availability = outcome;
        await act(async () => preWake.resolve(response));
        expect(result.current).toMatchObject({
          severity: "unknown",
          refreshing: true,
          snapshot: { host_memory: { is_stale: true }, smb_storage: [] },
          smbCoverageNotes: ["Some SMB storage readings are unavailable."],
        });
      }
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

    it.each([false, true])("keeps the wake badge or shows Checking after sleep (elapsed clock advances: %s)", async (elapsedAdvances) => {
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
      expect(result.current).toMatchObject({ severity: elapsedAdvances ? "unknown" : "ok", checking: elapsedAdvances, refreshing: true });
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

    it.each(["backend", "Companion"] as const)("keeps the wake badge at first focus while %s is still recovering", async (source) => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      const focused = vi.mocked(document.hasFocus);
      const snapshot = vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => freshSnapshot());
      const capacity = vi.mocked(companionService.getDrivesCapacity).mockImplementation(async () => healthyCapacity());
      const { result } = renderHook(useSystemHealthMonitoring, { initialProps: options });
      await act(async () => {});
      expect(result.current).toMatchObject({ severity: "ok", refreshing: false });

      focused.mockReturnValue(false);
      act(() => window.dispatchEvent(new Event("blur")));
      expect(result.current.refreshing).toBe(false);
      if (source === "backend") snapshot.mockRejectedValue(new Error("Network unavailable"));
      else capacity.mockRejectedValue(new Error("Companion unavailable"));
      vi.setSystemTime(Date.now() + 60_000);
      await advance(POLLING_RECOVERY_MS + 5_000);
      expect(snapshot.mock.calls.length).toBeGreaterThan(1);
      expect(capacity.mock.calls.length).toBeGreaterThan(1);

      const backend = deferred<HealthMonitoringSnapshot>();
      const local = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
      if (source === "backend") snapshot.mockReturnValueOnce(backend.promise);
      else capacity.mockReturnValueOnce(local.promise);
      focused.mockReturnValue(true);
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(result.current).toMatchObject({ severity: "ok", refreshing: true, headline: "Refreshing health checks" });
      if (source === "backend") expect(result.current.snapshot?.host_memory.is_stale).toBe(true);
      else expect(result.current.localDrives[0]?.is_stale).toBe(true);

      await advance(500);
      expect(result.current.severity).toBe("ok");
      await act(async () => {
        if (source === "backend") backend.resolve(freshSnapshot());
        else local.resolve(healthyCapacity());
      });
      expect(result.current).toMatchObject({ severity: "ok", refreshing: false });
    });

    it.each(["stale", "collecting", "denied", "backend failure", "Companion timeout"] as const)(
      "handles %s during wake recovery after policy renewal",
      async (outcome) => {
        const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
        const focused = vi.mocked(document.hasFocus);
        const snapshot = vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => freshSnapshot());
        const capacity = vi.mocked(companionService.getDrivesCapacity).mockImplementation(async () => healthyCapacity());
        const { result } = renderHook(useSystemHealthMonitoring, { initialProps: options });
        await act(async () => {});
        expect(result.current.severity).toBe("ok");

        focused.mockReturnValue(false);
        visibility.mockReturnValue("hidden");
        await act(async () => document.dispatchEvent(new Event("visibilitychange")));
        await advance(120_000);

        if (outcome === "backend failure") snapshot.mockRejectedValue(new Error("Network unavailable"));
        else {
          snapshot.mockImplementation(async () => {
            const next = freshSnapshot();
            if (outcome === "denied") next.smb_storage = [];
            if (outcome === "stale" || outcome === "collecting") {
              next.host_memory = { ...next.host_memory, availability: outcome, severity: "unknown", is_stale: outcome === "stale" };
            }
            return next;
          });
        }
        const local = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
        capacity.mockReturnValue(local.promise);
        visibility.mockReturnValue("visible");
        await act(async () => document.dispatchEvent(new Event("visibilitychange")));
        expect(result.current).toMatchObject({ severity: "unknown", checking: outcome !== "denied" });

        // Wait past the first capacity request's timeout and the normal startup limit before taking focus.
        await advance(16_000);
        focused.mockReturnValue(true);
        await act(async () => window.dispatchEvent(new Event("focus")));
        expect(result.current).toMatchObject({ severity: "unknown", checking: outcome !== "denied" });

        await act(async () => local.resolve(healthyCapacity()));
        expect(result.current).toMatchObject({
          severity: outcome === "Companion timeout" ? "ok" : "unknown",
          checking: outcome !== "denied" && outcome !== "Companion timeout",
        });

        snapshot.mockImplementation(async () => freshSnapshot());
        await act(async () => window.dispatchEvent(new Event("online")));
        expect(result.current).toMatchObject({ severity: "ok", checking: false, refreshing: false });
      }
    );

    it("reports a sustained Companion outage without waiting for a visible window to get focus", async () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      const focused = vi.mocked(document.hasFocus);
      vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => freshSnapshot());
      vi.mocked(companionService.getDrivesCapacity)
        .mockImplementationOnce(async () => healthyCapacity())
        .mockRejectedValue(new Error("Companion unavailable"));
      const { result } = renderHook(useSystemHealthMonitoring, { initialProps: options });
      await act(async () => {});
      expect(result.current.severity).toBe("ok");

      focused.mockReturnValue(false);
      await act(async () => window.dispatchEvent(new Event("blur")));
      vi.setSystemTime(Date.now() + 60_000);
      await advance(30_000);
      expect(result.current).toMatchObject({ severity: "ok", refreshing: true });
      await advance(1_000);
      expect(result.current).toMatchObject({ visible: true, severity: "unknown", refreshing: false });

      focused.mockReturnValue(true);
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(result.current).toMatchObject({ severity: "unknown", refreshing: false });
    });

    it.each(["unpaired", "needs_repair", "replacement", "cross-tab replacement", "secret removal"] as const)(
      "discards a saved local-drive error after %s",
      async (change) => {
        const originalSecret = "original-test-secret";
        companionSession.storeSecret(originalSecret);
        const failingDrive = healthyCapacity();
        requireTestValue(failingDrive.items[0]).available_bytes = 0;
        const oldCapacity = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
        vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => freshSnapshot());
        vi.mocked(companionService.getDrivesCapacity)
          .mockResolvedValueOnce(failingDrive)
          .mockReturnValueOnce(oldCapacity.promise)
          .mockRejectedValue(new Error("Companion unavailable"));
        const initialProps: Parameters<typeof useSystemHealthMonitoring>[0] = options;
        const { result, rerender } = renderHook(useSystemHealthMonitoring, { initialProps });
        await act(async () => {});
        expect(result.current.severity).toBe("error");

        vi.setSystemTime(Date.now() + 60_000);
        await act(async () => window.dispatchEvent(new Event("focus")));
        expect(result.current).toMatchObject({ severity: "error", refreshing: true });

        if (change === "replacement") await act(async () => companionSession.storeSecret("replacement-test-secret"));
        else if (change === "cross-tab replacement" || change === "secret removal") {
          const key = "companion_secret";
          const newValue = change === "cross-tab replacement" ? "replacement-test-secret" : null;
          if (newValue === null) {
            vi.mocked(hasStoredSecret).mockReturnValue(false);
            localStorage.removeItem(key);
          } else localStorage.setItem(key, newValue);
          const event = new StorageEvent("storage", { key, oldValue: originalSecret, newValue });
          Object.defineProperty(event, "storageArea", { value: window.localStorage });
          await act(async () => window.dispatchEvent(event));
        } else await act(async () => rerender({ ...options, companionStatus: change }));

        const severity = change === "unpaired" ? "ok" : "unknown";
        expect(result.current).toMatchObject({ severity, refreshing: false });
        await act(async () => oldCapacity.resolve(failingDrive));
        expect(result.current).toMatchObject({ severity, refreshing: false });
      }
    );

    it.each(["ok", "error"] as const)("keeps a committed %s badge across unpairing and a later wake", async (severity) => {
      const snapshot = vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => {
        const next = freshSnapshot();
        next.host_memory.severity = severity;
        return next;
      });
      const initialProps: Parameters<typeof useSystemHealthMonitoring>[0] = options;
      const { result, rerender } = renderHook(useSystemHealthMonitoring, { initialProps });
      await act(async () => {});
      expect(result.current.severity).toBe(severity);

      await act(async () => rerender({ ...options, companionStatus: "unpaired" }));
      expect(result.current.severity).toBe(severity);

      const backend = deferred<HealthMonitoringSnapshot>();
      snapshot.mockReturnValue(backend.promise);
      vi.setSystemTime(Date.now() + 60_000);
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(result.current).toMatchObject({ severity, refreshing: true, snapshot: { host_memory: { is_stale: true } } });
    });

    it("refreshes only local capacity and removes departed drives on a same-pairing list update", async () => {
      const system = { driveId: "c", name: "System", path: "" };
      const usb = { driveId: "usb", name: "USB", path: "" };
      companionSession.setState("paired", [system, usb]);
      const originalCapacity = healthyCapacity();
      originalCapacity.items.push({ ...requireTestValue(originalCapacity.items[0]), id: usb.driveId, name: usb.name });
      const backend = deferred<HealthMonitoringSnapshot>();
      const previousLocal = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
      const nextLocal = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
      const snapshot = vi.mocked(api.getHealthMonitoringSnapshot).mockResolvedValueOnce(freshSnapshot()).mockReturnValue(backend.promise);
      const capacity = vi
        .mocked(companionService.getDrivesCapacity)
        .mockResolvedValueOnce(originalCapacity)
        .mockReturnValueOnce(previousLocal.promise)
        .mockReturnValue(nextLocal.promise);
      const { result } = renderHook(useSystemHealthMonitoring, { initialProps: options });
      await act(async () => {});
      expect(result.current.severity).toBe("ok");

      vi.setSystemTime(Date.now() + 60_000);
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(result.current).toMatchObject({ severity: "ok", refreshing: true });
      const policyCalls = vi.mocked(api.getHealthMonitoringClientPolicy).mock.calls.length;
      const backendSignal = requireTestValue(snapshot.mock.calls[1]?.[1]?.signal);
      const oldCapacitySignal = requireTestValue(capacity.mock.calls[1]?.[0]?.signal);

      await act(async () => companionSession.setState("paired", [system]));
      expect(result.current).toMatchObject({ severity: "ok", refreshing: true });
      expect(result.current.localDrives.map((row) => row.label)).toEqual(["System"]);
      expect(backendSignal.aborted).toBe(false);
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(api.getHealthMonitoringClientPolicy).toHaveBeenCalledTimes(policyCalls);
      expect(oldCapacitySignal.aborted).toBe(true);
      expect(capacity).toHaveBeenCalledTimes(3);

      await act(async () => previousLocal.resolve(originalCapacity));
      expect(result.current.localDrives.map((row) => row.label)).toEqual(["System"]);
      await act(async () => backend.resolve(freshSnapshot()));
      await act(async () => nextLocal.resolve(healthyCapacity()));
      expect(result.current).toMatchObject({ severity: "ok", refreshing: false });
    });

    it.each([
      { outcome: "failure", backendSeverity: "ok" },
      { outcome: "timeout", backendSeverity: "ok" },
      { outcome: "omission", backendSeverity: "ok" },
      { outcome: "failure", backendSeverity: "warning" },
    ] as const)(
      "reports incomplete local coverage after $outcome while backend is $backendSeverity",
      async ({ outcome, backendSeverity }) => {
        const system = { driveId: "c", name: "System", path: "" };
        const usb = { driveId: "usb", name: "USB", path: "" };
        companionSession.setState("paired", [system]);
        vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async () => {
          const snapshot = freshSnapshot();
          snapshot.host_memory.severity = backendSeverity;
          snapshot.cpu_temperature = {
            ...snapshot.cpu_temperature,
            availability: "available",
            severity: "ok",
            incomplete_coverage: false,
          };
          return snapshot;
        });
        const firstCheck = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
        vi.mocked(companionService.getDrivesCapacity)
          .mockResolvedValueOnce(healthyCapacity())
          .mockReturnValueOnce(firstCheck.promise)
          .mockImplementation(async () => {
            const listing = healthyCapacity();
            listing.items.push({ ...requireTestValue(listing.items[0]), id: usb.driveId, name: usb.name });
            return listing;
          });
        const { result } = renderHook(useSystemHealthMonitoring, { initialProps: options });
        await act(async () => {});
        expect(result.current).toMatchObject({ severity: backendSeverity, incompleteCoverage: false });

        const waitingSeverity = backendSeverity === "ok" ? "unknown" : backendSeverity;
        await act(async () => companionSession.setState("paired", [system, usb]));
        expect(result.current).toMatchObject({
          severity: waitingSeverity,
          checking: backendSeverity === "ok",
          incompleteCoverage: true,
          localDrives: [{ label: "System", severity: "ok" }],
        });

        if (outcome === "timeout") await advance(HEALTH_REQUEST_TIMEOUT_MS);
        else if (outcome === "failure") await act(async () => firstCheck.reject(new Error("Companion unavailable")));
        else await act(async () => firstCheck.resolve(healthyCapacity()));
        expect(result.current).toMatchObject({
          severity: waitingSeverity,
          checking: false,
          incompleteCoverage: true,
          localDrives: [{ label: "System", severity: "ok" }],
        });

        await advance(2_000);
        expect(result.current).toMatchObject({ severity: backendSeverity, checking: false, incompleteCoverage: false });
        expect(result.current.localDrives.map((row) => row.label)).toEqual(["System", "USB"]);
      }
    );

    it.each(["policy expiry", "policy denial", "sign-out"] as const)("resets missing added-drive coverage after %s", async (reset) => {
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      const system = { driveId: "c", name: "System", path: "" };
      const usb = { driveId: "usb", name: "USB", path: "" };
      companionSession.setState("paired", [system]);
      const policy = vi.mocked(api.getHealthMonitoringClientPolicy);
      const snapshot = vi.mocked(api.getHealthMonitoringSnapshot).mockImplementation(async (ids) => freshSnapshot(ids));
      const capacity = vi.mocked(companionService.getDrivesCapacity).mockImplementation(async () => healthyCapacity());
      const { result, rerender } = renderHook(useSystemHealthMonitoring, { initialProps: optionsWithoutSmb });
      await act(async () => {});
      expect(result.current.severity).toBe("ok");

      await act(async () => companionSession.setState("paired", [system, usb]));
      expect(result.current).toMatchObject({ severity: "unknown", checking: false });

      if (reset === "policy expiry") {
        visibility.mockReturnValue("hidden");
        await act(async () => document.dispatchEvent(new Event("visibilitychange")));
        await advance(120_000);
      } else if (reset === "policy denial") {
        policy.mockResolvedValueOnce({ ...permittedPolicy, permitted: false, thresholds: null });
        await act(async () => publishHealthMonitoringSettingsChanged());
      } else {
        await act(async () => rerender({ ...optionsWithoutSmb, authenticated: false }));
      }

      const backend = deferred<HealthMonitoringSnapshot>();
      const local = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
      snapshot.mockReturnValueOnce(backend.promise);
      capacity.mockReturnValueOnce(local.promise);
      if (reset === "policy expiry") {
        visibility.mockReturnValue("visible");
        await act(async () => document.dispatchEvent(new Event("visibilitychange")));
      } else if (reset === "policy denial") {
        expect(result.current.visible).toBe(false);
        await act(async () => publishHealthMonitoringSettingsChanged());
      } else {
        expect(result.current.visible).toBe(false);
        await act(async () => rerender(optionsWithoutSmb));
      }
      expect(result.current).toMatchObject({ visible: true, severity: "unknown", checking: true });

      await act(async () => backend.resolve(freshSnapshot([])));
      expect(result.current.checking).toBe(true);
      await act(async () => local.resolve(healthyCapacity()));
      expect(result.current).toMatchObject({ severity: reset === "policy expiry" ? "unknown" : "ok", checking: false });
    });

    it.each(["ok", "warning", "error"] as const)(
      "handles a saved %s badge while checking a new drive after wake",
      async (savedSeverity) => {
        const system = { driveId: "c", name: "System", path: "" };
        const usb = { driveId: "usb", name: "USB", path: "" };
        companionSession.setState("paired", [system]);
        const initial = freshSnapshot([]);
        initial.host_memory.severity = savedSeverity;
        const backend = deferred<HealthMonitoringSnapshot>();
        vi.mocked(api.getHealthMonitoringSnapshot).mockResolvedValueOnce(initial).mockReturnValueOnce(backend.promise);
        const capacity = vi.mocked(companionService.getDrivesCapacity).mockImplementation(async () => healthyCapacity());
        const { result } = renderHook(useSystemHealthMonitoring, { initialProps: optionsWithoutSmb });
        await act(async () => {});
        expect(result.current.severity).toBe(savedSeverity);

        vi.setSystemTime(Date.now() + 60_000);
        await act(async () => window.dispatchEvent(new Event("focus")));
        expect(result.current).toMatchObject({ severity: savedSeverity, refreshing: true });

        const local = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
        capacity.mockReturnValueOnce(local.promise);
        await act(async () => companionSession.setState("paired", [system, usb]));
        expect(result.current).toMatchObject({
          severity: savedSeverity === "ok" ? "unknown" : savedSeverity,
          checking: savedSeverity === "ok",
          refreshing: true,
        });

        const listing = healthyCapacity();
        listing.items.push({ ...requireTestValue(listing.items[0]), id: usb.driveId, name: usb.name });
        await act(async () => local.resolve(listing));
        await act(async () => backend.resolve(freshSnapshot([])));
        expect(result.current).toMatchObject({ severity: "ok", checking: false, refreshing: false });
      }
    );

    it("uses only the remaining badge time after another sleep and blur during recovery", async () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      const focused = vi.mocked(document.hasFocus);
      const elapsed = performance.now.bind(performance);
      let sleepOffset = 0;
      vi.spyOn(performance, "now").mockImplementation(() => elapsed() + sleepOffset);
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockImplementationOnce(async () => freshSnapshot())
        .mockRejectedValue(new Error("Network unavailable"));
      const { result } = renderHook(useSystemHealthMonitoring, { initialProps: options });
      await act(async () => {});

      vi.setSystemTime(Date.now() + 60_000);
      await act(async () => window.dispatchEvent(new Event("focus")));
      const spent = 5_000;
      await advance(spent);
      expect(result.current).toMatchObject({ severity: "ok", refreshing: true });

      sleepOffset = 60_000;
      vi.setSystemTime(Date.now() + sleepOffset);
      focused.mockReturnValue(false);
      act(() => window.dispatchEvent(new Event("blur")));
      await advance(POLLING_RECOVERY_MS + spent);

      focused.mockReturnValue(true);
      await act(async () => window.dispatchEvent(new Event("focus")));
      await advance(POLLING_RECOVERY_MS - spent - 1);
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(result.current).toMatchObject({ severity: "ok", refreshing: true });
      await advance(1);
      expect(result.current).toMatchObject({ severity: "unknown", refreshing: false });
    });

    it.each([
      { availability: "collecting", pendingSeverity: "ok" },
      { availability: "stale", pendingSeverity: "ok" },
      { availability: "offline", pendingSeverity: "unknown" },
      { availability: "timeout", pendingSeverity: "unknown" },
      { availability: "unavailable", pendingSeverity: "unknown" },
      { availability: "invalid", pendingSeverity: "unknown" },
      { availability: "unsupported", pendingSeverity: "unknown" },
    ] as const)(
      "shows $pendingSeverity for a post-wake $availability SMB result while Companion is still pending",
      async ({ availability, pendingSeverity }) => {
        const backend = deferred<HealthMonitoringSnapshot>();
        const capacity = deferred<Awaited<ReturnType<typeof companionService.getDrivesCapacity>>>();
        vi.mocked(api.getHealthMonitoringSnapshot).mockResolvedValueOnce(freshSnapshot()).mockReturnValueOnce(backend.promise);
        vi.mocked(companionService.getDrivesCapacity).mockResolvedValueOnce(healthyCapacity()).mockReturnValueOnce(capacity.promise);
        const { result } = renderHook(useSystemHealthMonitoring, { initialProps: options });
        await act(async () => {});

        vi.setSystemTime(Date.now() + 60_000);
        await act(async () => window.dispatchEvent(new Event("focus")));
        expect(result.current).toMatchObject({
          severity: "ok",
          headline: "Refreshing health checks",
          refreshing: true,
          smbCoverageNotes: [],
          snapshot: { smb_storage: [{ is_stale: true }] },
        });

        const snapshot = freshSnapshot();
        const share = requireTestValue(snapshot.smb_storage[0]);
        share.availability = availability;
        share.severity = "unknown";
        await act(async () => backend.resolve(snapshot));
        expect(result.current).toMatchObject({
          severity: pendingSeverity,
          headline: pendingSeverity === "ok" ? "Refreshing health checks" : "Some checks are unavailable",
          refreshing: true,
          smbCoverageNotes: pendingSeverity === "ok" ? [] : ["Some SMB storage readings are unavailable."],
          snapshot: { smb_storage: [{ availability }] },
        });

        await act(async () => capacity.resolve(healthyCapacity()));
        expect(result.current).toMatchObject({
          severity: "unknown",
          refreshing: false,
          smbCoverageNotes: ["Some SMB storage readings are unavailable."],
        });
      }
    );

    it.each(["response", "timeout"])("starts the wake badge window on return after a hidden snapshot %s", async (outcome) => {
      const preWake = deferred<HealthMonitoringSnapshot>();
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockResolvedValueOnce(freshSnapshot())
        .mockReturnValueOnce(preWake.promise)
        .mockRejectedValue(new Error("offline"));
      const { result } = renderHook(useSystemHealthMonitoring, { initialProps: { ...options, dialogOpen: true } });
      await act(async () => {});
      expect(result.current.severity).toBe("ok");
      await advance(5_000);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(2);

      visibility.mockReturnValue("hidden");
      await advance(6_000);
      if (outcome === "response") {
        const hidden = freshSnapshot();
        hidden.host_memory.used_percent = 30;
        await act(async () => preWake.resolve(hidden));
      } else {
        await advance(HEALTH_REQUEST_TIMEOUT_MS - 6_000);
      }
      expect(result.current).toMatchObject({
        refreshing: false,
        snapshot: { host_memory: { is_stale: true, used_percent: baseSnapshot.host_memory.used_percent } },
      });
      await advance(POLLING_RECOVERY_MS);
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(2);

      visibility.mockReturnValue("visible");
      await act(async () => document.dispatchEvent(new Event("visibilitychange")));
      expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(3);
      await advance(POLLING_RECOVERY_MS - 1);
      expect(result.current).toMatchObject({ severity: "ok", refreshing: true });
      await advance(1);
      expect(result.current).toMatchObject({ severity: "unknown", refreshing: false });
    });

    it("does not reuse the hidden wake badge if the wall clock was corrected before return", async () => {
      const hiddenSnapshot = deferred<HealthMonitoringSnapshot>();
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      vi.mocked(api.getHealthMonitoringSnapshot)
        .mockResolvedValueOnce(freshSnapshot())
        .mockReturnValueOnce(hiddenSnapshot.promise)
        .mockImplementationOnce(async () => {
          const snapshot = freshSnapshot();
          snapshot.host_memory.severity = "warning";
          return snapshot;
        })
        .mockImplementation(() => new Promise(() => undefined));
      const { result } = renderHook(useSystemHealthMonitoring, { initialProps: { ...options, dialogOpen: true } });
      await act(async () => {});
      expect(result.current.severity).toBe("ok");
      await advance(5_000);

      const originalTime = Date.now();
      visibility.mockReturnValue("hidden");
      vi.setSystemTime(originalTime + 60_000);
      await act(async () => hiddenSnapshot.resolve(freshSnapshot()));
      expect(result.current).toMatchObject({ refreshing: false, snapshot: { host_memory: { is_stale: true } } });

      vi.setSystemTime(originalTime);
      visibility.mockReturnValue("visible");
      await act(async () => document.dispatchEvent(new Event("visibilitychange")));
      expect(result.current).toMatchObject({ severity: "warning", refreshing: false });

      vi.setSystemTime(originalTime + 60_000);
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(result.current).toMatchObject({
        severity: "warning",
        refreshing: true,
        snapshot: { host_memory: { is_stale: true } },
      });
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

    it.each(["sign-out", "identity change", "policy denial", "policy expiry"] as const)(
      "discards a late snapshot after %s",
      async (cause) => {
        const late = deferred<HealthMonitoringSnapshot>();
        vi.mocked(api.getHealthMonitoringSnapshot).mockResolvedValueOnce(freshSnapshot()).mockReturnValueOnce(late.promise);
        const { result } = renderHook(useSystemHealthMonitoring, { initialProps: { ...options, dialogOpen: true } });
        await act(async () => {});
        await advance(5_000);
        expect(result.current.snapshot).not.toBeNull();
        expect(api.getHealthMonitoringSnapshot).toHaveBeenCalledTimes(2);

        await act(async () => {
          if (cause === "sign-out") authSession.clear();
          else if (cause === "identity change") {
            vi.mocked(api.getHealthMonitoringClientPolicy).mockReturnValue(new Promise(() => undefined));
            authSession.setAuthenticated(
              { access_token: "second-test-session", token_type: "bearer", user_id: "second-test-user", username: "second-test-user" },
              false
            );
          } else if (cause === "policy denial") {
            vi.mocked(api.getHealthMonitoringClientPolicy).mockResolvedValue({ ...permittedPolicy, permitted: false });
            publishHealthMonitoringSettingsChanged();
          } else {
            vi.mocked(api.getHealthMonitoringClientPolicy).mockReturnValue(new Promise(() => undefined));
            vi.spyOn(performance, "now").mockReturnValue(120_000);
            window.dispatchEvent(new Event("focus"));
          }
        });
        expect(result.current).toMatchObject({ visible: false, snapshot: null });
        await act(async () => late.resolve(freshSnapshot()));
        expect(result.current).toMatchObject({ visible: false, snapshot: null });
        if (cause === "identity change") await act(async () => authSession.clear());
      }
    );
  });
});
