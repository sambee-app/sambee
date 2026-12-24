import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../i18n";
import api from "../../services/api";
import { authSession } from "../../services/authSession";
import { CompanionLocalBackend, SambeeSmbBackend } from "../../services/storageBackends";
import { BrowserStorageBackendRegistry } from "../../services/storageRegistry";
import { resetCurrentUserSettingsStoreForTests } from "../../services/userSettingsStore";
import { createMockAuthToken } from "../../test/fixtures/users";
import {
  type ApiMock,
  createFakeContentProviderRegistry,
  createStorageBackedTestContentProviderRegistry,
  setupSuccessfulApiMocks,
} from "../../test/helpers";
import { requireTestValue } from "../../test/helpers/assertions";
import { SambeeThemeProvider } from "../../theme/ThemeContext";
import { type Connection, FileType, type LocalLinkTargetListing } from "../../types";
import { NATIVE_SMB_UNSUPPORTED_PLATFORM_MESSAGE } from "../../types/companionNativeEdit";
import { setCompanionDesktopPlatformForTesting } from "../../utils/platform";
import type { ContentProviderRegistry } from "../FileBrowser/contentProviders";
import type { UseFileBrowserPaneConfig } from "../FileBrowser/types";
import {
  DIRECTORY_CACHE_MAX_ENTRIES,
  DIRECTORY_CACHE_STALE_MAX_AGE_MS,
  DIRECTORY_CACHE_TTL_MS,
  shouldLoadNextVirtualPage,
  useFileBrowserPane as useFileBrowserPaneImplementation,
} from "../FileBrowser/useFileBrowserPane";
import { getPreferredViewerId, setPreferredViewerId } from "../FileBrowser/viewerPreferences";
import { mockConnections, mockDirectoryListing, mockEmptyDirectory, mockNestedDirectory } from "./FileBrowser.test.utils";

vi.mock("../../services/api");
vi.mock("../FileBrowser/viewerPreferences", () => ({
  getPreferredViewerId: vi.fn(),
  setPreferredViewerId: vi.fn(),
}));

const paneContentProviders = createStorageBackedTestContentProviderRegistry(mockConnections);

function createSmbStorageRegistry(connections: readonly Connection[] = mockConnections) {
  return new BrowserStorageBackendRegistry(
    { capabilityRevision: 1, connections, companion: { status: "unavailable", revision: 1, drives: [], error: null } },
    { smb: new SambeeSmbBackend(), local: new CompanionLocalBackend() }
  );
}

function useFileBrowserPane(config: Omit<UseFileBrowserPaneConfig, "contentProviders"> & { contentProviders?: ContentProviderRegistry }) {
  const { contentProviders = paneContentProviders, ...rest } = config;
  return useFileBrowserPaneImplementation({ ...rest, contentProviders });
}

function deferred<T>() {
  let resolve: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve: (value: T) => resolve(value) };
}

function createScrollList(height: number, clientHeight: number, initialScrollHeight: number) {
  const list = document.createElement("div");
  list.tabIndex = 0;
  list.style.height = `${height}px`;
  document.body.appendChild(list);
  let offset = 0;
  let scrollHeight = initialScrollHeight;
  const write = vi.fn((value: number) => {
    offset = Math.max(0, Math.min(value, scrollHeight - height));
  });
  Object.defineProperties(list, {
    clientHeight: { value: clientHeight },
    offsetHeight: { value: clientHeight },
    offsetWidth: { value: 600 },
    scrollHeight: { get: () => scrollHeight },
    scrollTop: { get: () => offset, set: write },
    scrollTo: {
      value: ({ top }: ScrollToOptions) => {
        if (top !== undefined) write(top);
      },
    },
  });
  return {
    list,
    write,
    setScrollHeight: (value: number) => {
      scrollHeight = value;
      offset = Math.max(0, Math.min(offset, scrollHeight - height));
    },
  };
}

function createLocalStorageRegistry() {
  const backend = {
    async resolveActivation(item: { target: { driveId: string }; path: string }) {
      const activation = await api.resolveLocalActivation(`local-drive:${item.target.driveId}`, item.path);
      return {
        connectionId: `local-drive:${activation.drive_id}`,
        path: activation.path,
        type: activation.item.type,
        item: activation.item,
      };
    },
    async openInNativeApp(item: { target: { driveId: string }; path: string }, options: { forcePicker: boolean }) {
      await api.openLocalFile(`local-drive:${item.target.driveId}`, item.path, { forcePicker: options.forcePicker });
      return { kind: "opened-locally" as const };
    },
  };
  return {
    resolveItem: vi.fn(({ connectionId, path }: { connectionId: string; path: string }) => {
      const target = { kind: "local" as const, driveId: connectionId.replace("local-drive:", "") };
      return { target, path, resolvedTarget: { target, connection: null, capabilitySnapshot: { capabilityRevision: 1 } } };
    }),
    getCapabilities: vi.fn(() => ({ canOpenInNativeApp: true, readable: true, writable: true })),
    getBackend: vi.fn(() => backend),
  };
}

describe("useFileBrowserPane", () => {
  const wrapper = ({ children }: { children: ReactNode }) => <SambeeThemeProvider>{children}</SambeeThemeProvider>;

  beforeEach(() => {
    vi.clearAllMocks();
    setCompanionDesktopPlatformForTesting(undefined);
    resetCurrentUserSettingsStoreForTests();
    authSession.setAuthenticated(createMockAuthToken({ access_token: "fake-token", token_type: "bearer" }), false);
    setupSuccessfulApiMocks(api as unknown as ApiMock);
    vi.mocked(getPreferredViewerId).mockResolvedValue(null);
    vi.mocked(setPreferredViewerId).mockResolvedValue();
  });

  it("extends mouse ranges from a path anchor and resets it when selection ends", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.sortedFiles).toHaveLength(3));

    act(() => result.current.selectItemFromIcon(requireTestValue(result.current.sortedFiles[0]), 0, false, false));
    act(() => result.current.selectItemFromIcon(requireTestValue(result.current.sortedFiles[2]), 2, true, false));
    expect([...result.current.selectedFiles]).toEqual(result.current.sortedFiles.map((file) => file.path));

    act(() => result.current.selectItemFromIcon(requireTestValue(result.current.sortedFiles[1]), 1, false, false));
    act(() => result.current.selectItemFromIcon(requireTestValue(result.current.sortedFiles[0]), 0, true, true));
    expect(result.current.selectedFiles.size).toBe(3);

    act(() => result.current.handleClearSelection());
    act(() => result.current.selectItemFromIcon(requireTestValue(result.current.sortedFiles[2]), 2, true, false));
    expect([...result.current.selectedFiles]).toEqual([requireTestValue(result.current.sortedFiles[2]).path]);
  });

  it("keeps earlier selections when extending a mouse range without Ctrl", async () => {
    const entries = ["A", "B", "C", "D", "E"].map((name) => ({ ...requireTestValue(mockDirectoryListing.items[2]), name, path: name }));
    vi.mocked(api.listDirectory).mockResolvedValue({ ...mockDirectoryListing, items: entries, total: entries.length });
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.sortedFiles).toHaveLength(5));

    const [first, , middle, , last] = result.current.sortedFiles;
    act(() => result.current.selectItemFromIcon(requireTestValue(first), 0, false, false));
    act(() => result.current.selectItemFromIcon(requireTestValue(middle), 2, false, false));
    act(() => result.current.selectItemFromIcon(requireTestValue(last), 4, true, false));

    expect(result.current.selectedFiles).toEqual(
      new Set([requireTestValue(first).path, ...result.current.sortedFiles.slice(2).map((file) => file.path)])
    );
  });

  it("adds a clicked item after a refresh removes the range anchor", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.sortedFiles).toHaveLength(3));

    const [first, middle, last] = result.current.sortedFiles;
    act(() => result.current.selectItemFromIcon(requireTestValue(first), 0, false, false));
    act(() => result.current.selectItemFromIcon(requireTestValue(last), 2, false, false));

    vi.mocked(api.listDirectory).mockResolvedValue({
      ...mockDirectoryListing,
      items: [requireTestValue(first), requireTestValue(middle)],
      total: 2,
    });
    act(() => result.current.handleRefresh());
    await waitFor(() => {
      expect(result.current.sortedFiles).toHaveLength(2);
      expect(result.current.selectedFiles).toEqual(new Set([requireTestValue(first).path]));
    });

    act(() => result.current.selectItemFromIcon(requireTestValue(middle), 1, true, true));
    expect(result.current.selectedFiles).toEqual(new Set([requireTestValue(first).path, requireTestValue(middle).path]));
  });

  it("uses a keyboard selection as the anchor for an icon range", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.sortedFiles).toHaveLength(3));

    const list = document.createElement("div");
    list.tabIndex = 0;
    document.body.appendChild(list);
    act(() => result.current.listContainerRef(list));
    list.focus();
    act(() => result.current.handleToggleSelection());
    expect(result.current.selectedFiles.size).toBe(1);
    act(() => result.current.selectItemFromIcon(requireTestValue(result.current.sortedFiles[2]), 2, true, false));
    expect([...result.current.selectedFiles]).toEqual(result.current.sortedFiles.map((file) => file.path));
    list.remove();
  });

  it("requests the next virtual page only near the rendered tail or for an underfilled viewport", () => {
    expect(
      shouldLoadNextVirtualPage({
        hasNextPage: true,
        isLoadingNextPage: false,
        lastRenderedIndex: 89,
        loadedItemCount: 100,
        scrollDirection: "forward",
        viewportIsUnderfilled: false,
      })
    ).toBe(true);
    expect(
      shouldLoadNextVirtualPage({
        hasNextPage: true,
        isLoadingNextPage: false,
        lastRenderedIndex: 40,
        loadedItemCount: 100,
        scrollDirection: "backward",
        viewportIsUnderfilled: false,
      })
    ).toBe(false);
    expect(
      shouldLoadNextVirtualPage({
        hasNextPage: true,
        isLoadingNextPage: false,
        lastRenderedIndex: 0,
        loadedItemCount: 1,
        scrollDirection: null,
        viewportIsUnderfilled: true,
      })
    ).toBe(true);
    expect(
      shouldLoadNextVirtualPage({
        hasNextPage: true,
        isLoadingNextPage: false,
        lastRenderedIndex: 99,
        loadedItemCount: 100,
        scrollDirection: "forward",
        viewportIsUnderfilled: null,
      })
    ).toBe(false);
    expect(
      shouldLoadNextVirtualPage({
        hasNextPage: true,
        isLoadingNextPage: true,
        lastRenderedIndex: 99,
        loadedItemCount: 100,
        scrollDirection: "forward",
        viewportIsUnderfilled: false,
      })
    ).toBe(false);
  });

  it("routes archive activation through the injected virtual-provider catalog", async () => {
    const capabilities = {
      browse: true,
      read: true,
      download: true,
      extract: false,
      mutate: true,
      openInNativeApp: true,
    };
    const list = vi.fn().mockResolvedValue({ items: [], total: 0, nextCursor: null });
    const physicalProvider = {
      id: "physical" as const,
      list,
      getCapabilities: () => capabilities,
      read: vi.fn(),
      beginEdit: vi.fn(),
      invalidatePdfDerivative: vi.fn(),
    };
    const virtualProvider = {
      ...physicalProvider,
      id: "bundle" as const,
      sourceExtensions: [".bundle"],
    };
    const providerRegistry = createFakeContentProviderRegistry([physicalProvider, virtualProvider]);
    const archive = {
      name: "project.bundle",
      path: "project.bundle",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };

    const { result } = renderHook(
      () => useFileBrowserPane({ rowHeight: 40, connections: mockConnections, contentProviders: providerRegistry }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("conn-1", "");
    });

    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });

    act(() => {
      result.current.handleFileClick(archive);
    });

    await waitFor(() => {
      expect(result.current.archiveLocation).toEqual({ providerId: "bundle", archivePath: "project.bundle", virtualPath: "" });
    });
    expect(providerRegistry.getVirtualProviderIdForFilename("project.bundle")).toBe("bundle");
  });

  it("ignores a stale route replay after starting a local directory navigation", async () => {
    const onNavigatePath = vi.fn();
    const documentsDirectory = mockDirectoryListing.items.find((item) => item.type === "directory" && item.name === "Documents");

    expect(documentsDirectory).toBeDefined();

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
          onNavigatePath,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("conn-1", "");
    });

    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
      expect(result.current.currentPath).toBe("");
    });

    act(() => {
      result.current.handleFileClick(documentsDirectory!);
    });

    await waitFor(() => {
      expect(result.current.currentPath).toBe("Documents");
    });

    act(() => {
      result.current.applyLocation("conn-1", "");
    });

    expect(result.current.currentPath).toBe("Documents");
    expect(onNavigatePath).toHaveBeenCalledWith("Documents");

    act(() => {
      result.current.applyLocation("conn-1", "Documents");
    });

    expect(result.current.currentPath).toBe("Documents");
  });

  it("ignores an out-of-order older route replay after a newer route has already been accepted", async () => {
    const onNavigatePath = vi.fn();
    const documentsDirectory = mockDirectoryListing.items.find((item) => item.type === "directory" && item.name === "Documents");

    expect(documentsDirectory).toBeDefined();

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
          onNavigatePath,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("conn-1", "", 1);
    });

    await waitFor(() => {
      expect(result.current.currentPath).toBe("");
    });

    act(() => {
      result.current.handleFileClick(documentsDirectory!);
    });

    await waitFor(() => {
      expect(result.current.currentPath).toBe("Documents");
    });

    act(() => {
      result.current.applyLocation("conn-1", "Documents", 3);
    });

    expect(result.current.currentPath).toBe("Documents");

    act(() => {
      result.current.applyLocation("conn-1", "", 2);
    });

    expect(result.current.currentPath).toBe("Documents");
    expect(onNavigatePath).toHaveBeenCalledWith("Documents");
  });

  it.each(["example.cjs", "example.clj", "Dockerfile"])("opens recognized language file %s without a viewer picker", async (filename) => {
    const file = {
      name: filename,
      path: filename,
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
      mime_type: "application/octet-stream",
    };
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => {
      result.current.applyLocation("conn-1", "");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });
    act(() => {
      result.current.handleOpenFileForFile(file, 0);
    });
    await waitFor(() => {
      expect(result.current.viewInfo).toMatchObject({ path: filename, viewerId: "text" });
    });
    expect(result.current.browserViewerPickerState).toBeNull();
  });

  it("restores a captured recovery snapshot with pane UI state", async () => {
    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("conn-1", "");
    });

    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
      expect(result.current.files.length).toBeGreaterThan(0);
    });

    act(() => {
      result.current.setSortBy("modified");
      result.current.setSortDirection("desc");
      result.current.handleSelectAll();
      result.current.setViewInfo({
        path: "readme.txt",
        mimeType: "text/plain",
        sessionId: "session-1",
      });
    });

    const snapshot = result.current.captureRecoverySnapshot();

    expect(snapshot).not.toBeNull();

    const { result: restoredResult } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    act(() => {
      restoredResult.current.restoreRecoverySnapshot(snapshot);
    });

    await waitFor(() => {
      expect(restoredResult.current.connectionId).toBe("conn-1");
      expect(restoredResult.current.currentPath).toBe("");
      expect(restoredResult.current.files).toEqual(mockDirectoryListing.items);
      expect(restoredResult.current.sortBy).toBe("modified");
      expect(restoredResult.current.sortDirection).toBe("desc");
      expect(restoredResult.current.selectedFiles.size).toBe(mockDirectoryListing.items.length);
      expect(restoredResult.current.viewInfo?.path).toBe("readme.txt");
    });
  });

  it("restores archive recovery snapshots as read-only virtual content", async () => {
    const archiveLocation = { providerId: "zip" as const, archivePath: "Archives/backup.zip", virtualPath: "docs" };
    const archiveMember = {
      name: "notes.txt",
      path: "docs/notes.txt",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "Archives/backup.zip", size: 1 },
      path: "docs",
      items: [{ ...archiveMember, state: "readable" }],

      page_size: 100,
    });

    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => {
      result.current.restoreRecoverySnapshot({
        connectionId: "conn-1",
        path: "Archives",
        archiveLocation,
        items: [archiveMember],
        sortBy: "name",
        sortDirection: "asc",
        focusedIndex: 0,
        focusedFileName: "notes.txt",
        selectedFileNames: [],
        viewInfo: {
          path: "docs/notes.txt",
          mimeType: "text/plain",
          viewerId: "text",
          virtualSource: {
            kind: "virtual",
            location: {
              kind: "virtual",
              providerId: "zip",
              connectionId: "conn-1",
              source: { kind: "physical", connectionId: "conn-1", path: "Archives/backup.zip" },
              path: "docs",
            },
            path: "docs/notes.txt",
          },
          sessionId: "archive-session",
        },
        scrollOffset: 0,
      });
    });

    await waitFor(() => {
      expect(result.current.archiveLocation).toEqual(archiveLocation);
      expect(result.current.contentCapabilities.mutate).toBe(false);
      expect(result.current.viewInfo?.virtualSource).toMatchObject({ kind: "virtual", path: "docs/notes.txt" });
    });
    expect(result.current.captureRecoverySnapshot()?.archiveLocation).toEqual(archiveLocation);

    act(() => {
      result.current.handleRenameForFile(result.current.files[0]!, 0);
      result.current.handleDeleteRequest({ requireListFocus: false });
    });
    expect(result.current.renameDialogOpen).toBe(false);
    expect(result.current.deleteDialogOpen).toBe(false);
  });

  it("normalizes same-drive absolute Windows paths for local-drive panes", async () => {
    const localDriveConnection = {
      ...requireTestValue(mockConnections[0]),
      id: "local-drive:d",
      slug: "d",
      type: "local",
      name: "Drive D",
    };

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localDriveConnection],
          storageRegistry: createLocalStorageRegistry() as never,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("local-drive:d", "d:\\temp");
    });

    await waitFor(() => {
      expect(result.current.connectionId).toBe("local-drive:d");
      expect(result.current.currentPath).toBe("temp");
    });
  });

  it("enriches a current local directory with deferred link target metadata", async () => {
    const localDriveConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    const linksListing = {
      path: "Links",
      total: 1,
      items: [
        {
          name: "Archive.lnk",
          path: "Links/Archive.lnk",
          type: FileType.FILE,
          is_readable: true,
          is_hidden: false,
          link_kind: "windows_shortcut" as const,
        },
      ],
    };
    vi.mocked(api.listDirectory).mockResolvedValue(linksListing);
    vi.mocked(api.listLocalLinkTargets).mockResolvedValue({
      items: [
        {
          source_path: "Links/Archive.lnk",
          state: "resolved",
          target: { name: "Archive", path: "C:\\Users\\Sambee\\Archive", type: "directory" },
        },
      ],
    });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localDriveConnection],
          storageRegistry: createLocalStorageRegistry() as never,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("local-drive:c", "Links");
    });

    await waitFor(() => {
      expect(result.current.files[0]?.link_target).toEqual({
        source_path: "Links/Archive.lnk",
        state: "resolved",
        target: { name: "Archive", path: "C:\\Users\\Sambee\\Archive", type: "directory" },
      });
    });
    expect(api.listLocalLinkTargets).toHaveBeenCalledWith(
      "local-drive:c",
      "Links",
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it("enriches cached local links when an earlier metadata request was interrupted", async () => {
    const localDriveConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    const linksListing = {
      path: "Links",
      total: 1,
      items: [
        {
          name: "Archive.lnk",
          path: "Links/Archive.lnk",
          type: FileType.FILE,
          is_readable: true,
          is_hidden: false,
          link_kind: "windows_shortcut" as const,
        },
      ],
    };
    const interruptedRequest = deferred<LocalLinkTargetListing>();
    const resolvedListing: LocalLinkTargetListing = {
      items: [
        {
          source_path: "Links/Archive.lnk",
          state: "resolved",
          target: { name: "Archive", type: "directory" },
        },
      ],
    };
    vi.mocked(api.listDirectory).mockImplementation(async (_connectionId, path = "") =>
      path === "Links" ? linksListing : { path, total: 0, items: [] }
    );
    vi.mocked(api.listLocalLinkTargets)
      .mockImplementationOnce(() => interruptedRequest.promise)
      .mockResolvedValueOnce(resolvedListing);

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localDriveConnection],
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("local-drive:c", "Links");
    });

    await waitFor(() => {
      expect(api.listLocalLinkTargets).toHaveBeenCalledTimes(1);
    });

    act(() => {
      result.current.applyLocation("local-drive:c", "");
    });

    await waitFor(() => {
      expect(result.current.currentPath).toBe("");
    });

    act(() => {
      result.current.applyLocation("local-drive:c", "Links");
    });

    await waitFor(() => {
      expect(result.current.files[0]?.link_target).toEqual(resolvedListing.items[0]);
    });
    expect(api.listLocalLinkTargets).toHaveBeenCalledTimes(2);
  });

  it("does not recreate an invalidated directory cache while enriching local links", async () => {
    const localDriveConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    const targets = deferred<LocalLinkTargetListing>();
    const linkEntry = {
      name: "Archive.lnk",
      path: "Links/Archive.lnk",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
      link_kind: "windows_shortcut" as const,
    };
    vi.mocked(api.listDirectory).mockImplementation(async (_connectionId, path = "") => ({
      path,
      items: path === "Links" ? [linkEntry] : [],
      total: path === "Links" ? 1 : 0,
    }));
    vi.mocked(api.listLocalLinkTargets).mockReturnValueOnce(targets.promise).mockResolvedValue({ items: [] });
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: [localDriveConnection] }), { wrapper });
    act(() => result.current.applyLocation("local-drive:c", "Links"));
    await waitFor(() => expect(api.listLocalLinkTargets).toHaveBeenCalledTimes(1));

    act(() => result.current.handleDirectoryChanged({ connectionId: "local-drive:c", path: "Links" }, { invalidateOnly: true }));
    await act(async () => {
      targets.resolve({
        items: [{ source_path: linkEntry.path, state: "resolved", target: { name: "Archive", type: "directory" } }],
      });
    });
    expect(result.current.files[0]?.link_target?.state).toBe("resolved");

    await act(async () => result.current.applyLocation("local-drive:c", "Elsewhere"));
    await act(async () => result.current.applyLocation("local-drive:c", "Links"));
    expect(api.listDirectory).toHaveBeenCalledTimes(3);
  });

  it("ignores deferred link target metadata after navigating away", async () => {
    const localDriveConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    const targets = deferred<LocalLinkTargetListing>();
    vi.mocked(api.listDirectory).mockImplementation(async (_connectionId, path = "") =>
      path === "Links"
        ? {
            path,
            total: 1,
            items: [
              {
                name: "Archive.lnk",
                path: "Links/Archive.lnk",
                type: FileType.FILE,
                is_readable: true,
                is_hidden: false,
                link_kind: "windows_shortcut" as const,
              },
            ],
          }
        : {
            path,
            total: 1,
            items: [
              {
                name: "elsewhere.txt",
                path: "Elsewhere/elsewhere.txt",
                type: FileType.FILE,
                is_readable: true,
                is_hidden: false,
              },
            ],
          }
    );
    vi.mocked(api.listLocalLinkTargets).mockReturnValueOnce(targets.promise);

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localDriveConnection],
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("local-drive:c", "Links");
    });
    await waitFor(() => {
      expect(api.listLocalLinkTargets).toHaveBeenCalled();
    });

    act(() => {
      result.current.applyLocation("local-drive:c", "Elsewhere");
    });
    await waitFor(() => {
      expect(result.current.files[0]?.name).toBe("elsewhere.txt");
    });

    await act(async () => {
      targets.resolve({
        items: [
          {
            source_path: "Links/Archive.lnk",
            state: "resolved",
            target: { name: "Archive", type: "directory" },
          },
        ],
      });
    });

    expect(result.current.files[0]?.name).toBe("elsewhere.txt");
    expect(result.current.files[0]?.link_target).toBeUndefined();
  });

  it("records a local directory only after Companion confirms its type", async () => {
    const localDriveConnection = {
      ...requireTestValue(mockConnections[0]),
      id: "local-drive:d",
      slug: "d",
      type: "local",
      name: "Drive D",
    };
    const documentsDirectory = mockDirectoryListing.items.find((item) => item.type === "directory" && item.name === "Documents");

    expect(documentsDirectory).toBeDefined();
    vi.mocked(api.getFileInfo).mockResolvedValue({ type: FileType.DIRECTORY } as never);
    vi.mocked(api.resolveLocalActivation).mockImplementation(async (_connectionId, path) => ({
      drive_id: "d",
      path,
      item: { ...documentsDirectory!, path, type: path === "Documents" ? FileType.DIRECTORY : FileType.FILE },
    }));
    const onNavigatePath = vi.fn();

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localDriveConnection],
          storageRegistry: createLocalStorageRegistry() as never,
          onNavigatePath,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("local-drive:d", "");
    });

    await waitFor(() => {
      expect(result.current.connectionId).toBe("local-drive:d");
    });

    act(() => {
      result.current.handleFileClick(documentsDirectory!);
    });

    await waitFor(() => expect(onNavigatePath).toHaveBeenCalledWith("Documents"));
    act(() => {
      result.current.applyLocation("local-drive:d", "Documents");
    });

    await waitFor(() => {
      expect(api.recordRecentDirectory).toHaveBeenCalledWith("local-drive:d", "Documents");
    });

    vi.mocked(api.getFileInfo).mockResolvedValue({ type: FileType.FILE } as never);

    act(() => {
      result.current.handleFileClick({ ...documentsDirectory!, name: "Other", path: "Other" });
    });

    await waitFor(() => expect(api.resolveLocalActivation).toHaveBeenCalledWith("local-drive:d", "Documents/Other"));
    expect(api.recordRecentDirectory).toHaveBeenCalledTimes(1);
  });

  it("navigates to a directory resolved from a local link on another drive", async () => {
    const sourceConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    const targetConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:d", slug: "d", type: "local", name: "Drive D" };
    const link = {
      name: "Archive.lnk",
      path: "Archive.lnk",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    const onNavigateDirectory = vi.fn();
    vi.mocked(api.resolveLocalActivation).mockResolvedValue({
      drive_id: "d",
      path: "Projects/Archive",
      item: {
        name: "Archive",
        path: "Projects/Archive",
        type: FileType.DIRECTORY,
        is_readable: true,
        is_hidden: false,
      },
    });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [sourceConnection, targetConnection],
          onNavigateDirectory,
          storageRegistry: createLocalStorageRegistry() as never,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("local-drive:c", "Links");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("local-drive:c");
    });
    act(() => {
      result.current.handleOpenFileForFile(link, 0);
    });

    await waitFor(() => {
      expect(api.resolveLocalActivation).toHaveBeenCalledWith("local-drive:c", "Links/Archive.lnk");
      expect(onNavigateDirectory).toHaveBeenCalledWith("local-drive:d", "Projects/Archive");
    });
  });

  it("opens a local ZIP as a virtual pane location instead of resolving a native file", async () => {
    const localConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    const archive = {
      name: "backup.zip",
      path: "backup.zip",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localConnection],
          storageRegistry: createLocalStorageRegistry() as never,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("local-drive:c", "Archives");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("local-drive:c");
    });
    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });

    await waitFor(() => {
      expect(result.current.archiveLocation).toEqual({ providerId: "zip", archivePath: "Archives/backup.zip", virtualPath: "" });
      expect(api.listArchiveDirectory).toHaveBeenCalledWith("local-drive:c", "Archives/backup.zip", "", {
        pageSize: 100,
        signal: expect.any(AbortSignal),
      });
    });
    expect(api.resolveLocalActivation).not.toHaveBeenCalled();
  });

  it("loads subsequent archive pages and appends their entries", async () => {
    const archive = {
      name: "backup.zip",
      path: "backup.zip",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    vi.mocked(api.listArchiveDirectory)
      .mockResolvedValueOnce({
        archive: { path: "backup.zip", size: 1 },
        path: "",
        items: [{ name: "first.txt", path: "first.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

        page_size: 1,
        next_cursor: "page-two",
      })
      .mockResolvedValueOnce({
        archive: { path: "backup.zip", size: 1 },
        path: "",
        items: [{ name: "second.txt", path: "second.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

        page_size: 1,
        next_cursor: null,
      });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("conn-1", "");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });

    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.files.map((file) => file.name)).toEqual(["first.txt"]);
      expect(result.current.archiveHasMore).toBe(true);
    });

    act(() => {
      result.current.loadMoreArchive();
    });
    await waitFor(() => {
      expect(result.current.files.map((file) => file.name)).toEqual(["first.txt", "second.txt"]);
      expect(result.current.archiveHasMore).toBe(false);
    });

    expect(api.listArchiveDirectory).toHaveBeenLastCalledWith("conn-1", "backup.zip", "", {
      cursor: "page-two",
      pageSize: 100,
      signal: expect.any(AbortSignal),
    });
  });

  it("allows archive pagination after a refresh supersedes an in-flight append", async () => {
    const archive = {
      name: "backup.zip",
      path: "backup.zip",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    const pendingAppend = deferred<Awaited<ReturnType<typeof api.listArchiveDirectory>>>();
    vi.mocked(api.listArchiveDirectory)
      .mockResolvedValueOnce({
        archive: { path: "backup.zip", size: 1 },
        path: "",
        items: [{ name: "first.txt", path: "first.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

        page_size: 1,
        next_cursor: "page-two",
      })
      .mockImplementationOnce(() => pendingAppend.promise)
      .mockResolvedValueOnce({
        archive: { path: "backup.zip", size: 1 },
        path: "",
        items: [{ name: "refreshed.txt", path: "refreshed.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

        page_size: 1,
        next_cursor: "page-two",
      })
      .mockResolvedValueOnce({
        archive: { path: "backup.zip", size: 1 },
        path: "",
        items: [{ name: "second.txt", path: "second.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

        page_size: 1,
        next_cursor: null,
      });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("conn-1", "");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });

    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.archiveHasMore).toBe(true);
    });

    act(() => {
      result.current.loadMoreArchive();
    });
    await waitFor(() => {
      expect(result.current.archiveLoadingMore).toBe(true);
    });

    await act(async () => {
      await result.current.reloadCurrentLocation({ forceRefresh: true });
    });

    expect(result.current.archiveLoadingMore).toBe(false);

    act(() => {
      result.current.loadMoreArchive();
    });
    await waitFor(() => {
      expect(result.current.files.map((file) => file.name)).toEqual(["refreshed.txt", "second.txt"]);
      expect(result.current.archiveLoadingMore).toBe(false);
    });
  });

  it("navigates archive folders in the pane and returns to the containing directory from archive root", async () => {
    const archive = {
      name: "backup.zip",
      path: "backup.zip",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    vi.mocked(api.listDirectory).mockResolvedValue({
      path: "Archives",
      items: [
        { name: "aardvark.txt", path: "Archives/aardvark.txt", type: FileType.FILE, is_readable: true, is_hidden: false },
        { ...archive, path: "Archives/backup.zip" },
      ],
      total: 2,
    });
    vi.mocked(api.listArchiveDirectory).mockImplementation((_connectionId, _archivePath, virtualPath = "") =>
      Promise.resolve({
        archive: { path: "Archives/backup.zip", size: 1 },
        path: virtualPath,
        items:
          virtualPath === ""
            ? [
                { name: "alpha", path: "alpha", type: FileType.DIRECTORY, state: "readable", is_hidden: false },
                { name: "nested", path: "nested", type: FileType.DIRECTORY, state: "readable", is_hidden: false },
              ]
            : [{ name: "member.txt", path: "nested/member.txt", type: FileType.FILE, state: "readable", is_hidden: false }],
        total: 1,
        page_size: 100,
      })
    );

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("conn-1", "Archives");
    });
    await waitFor(() => {
      expect(result.current.currentPath).toBe("Archives");
    });

    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.archiveLocation).toEqual({ providerId: "zip", archivePath: "Archives/backup.zip", virtualPath: "" });
      expect(result.current.files.map((file) => file.name)).toEqual(["alpha", "nested"]);
    });

    const scrollContainer = document.createElement("div");
    act(() => {
      (result.current.parentRef as { current: HTMLDivElement | null }).current = scrollContainer as HTMLDivElement;
      scrollContainer.scrollTop = 96;
      const nestedDirectory = result.current.files.find((file) => file.name === "nested");
      expect(nestedDirectory).toBeDefined();
      result.current.handleFileClick(nestedDirectory!);
    });
    await waitFor(() => {
      expect(result.current.archiveLocation).toEqual({ providerId: "zip", archivePath: "Archives/backup.zip", virtualPath: "nested" });
      expect(result.current.files[0]?.name).toBe("member.txt");
    });

    act(() => {
      result.current.handleNavigateUpDirectory();
    });
    await waitFor(() => {
      expect(result.current.archiveLocation).toEqual({ providerId: "zip", archivePath: "Archives/backup.zip", virtualPath: "" });
      expect(result.current.focusedIndex).toBe(1);
      expect(scrollContainer.scrollTop).toBe(96);
    });

    act(() => {
      result.current.handleNavigateUpDirectory();
    });
    await waitFor(() => {
      expect(result.current.archiveLocation).toBeNull();
      expect(result.current.currentPath).toBe("Archives");
      expect(result.current.focusedIndex).toBe(1);
    });
  });

  it("ignores an archive viewer activation that completes after leaving the archive", async () => {
    const archive = { name: "backup.zip", path: "backup.zip", type: FileType.FILE, is_readable: true, is_hidden: false };
    const preferredViewer = deferred<"text" | null>();
    vi.mocked(getPreferredViewerId).mockReturnValueOnce(preferredViewer.promise);
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "backup.zip", size: 1 },
      path: "",
      items: [{ name: "notes.txt", path: "notes.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

      page_size: 100,
    });

    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => {
      result.current.applyLocation("conn-1", "Archives");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });
    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.files).toHaveLength(1);
    });

    act(() => {
      result.current.handleFileClick(result.current.files[0]!);
      result.current.handleNavigateUpDirectory();
    });
    await act(async () => {
      preferredViewer.resolve("text");
      await preferredViewer.promise;
    });

    expect(result.current.archiveLocation).toBeNull();
    expect(result.current.viewInfo).toBeNull();
  });

  it("ignores an archive viewer activation that completes after a route change", async () => {
    const archive = { name: "backup.zip", path: "backup.zip", type: FileType.FILE, is_readable: true, is_hidden: false };
    const preferredViewer = deferred<"text" | null>();
    vi.mocked(getPreferredViewerId).mockReturnValueOnce(preferredViewer.promise);
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "Archives/backup.zip", size: 1 },
      path: "",
      items: [{ name: "notes.txt", path: "notes.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

      page_size: 100,
    });

    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => {
      result.current.applyLocation("conn-1", "Archives");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });
    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.files).toHaveLength(1);
    });

    act(() => {
      result.current.handleFileClick(result.current.files[0]!);
      result.current.applyLocation("conn-1", "Elsewhere");
    });
    await act(async () => {
      preferredViewer.resolve("text");
      await preferredViewer.promise;
    });

    expect(result.current.archiveLocation).toBeNull();
    expect(result.current.currentPath).toBe("Elsewhere");
    expect(result.current.viewInfo).toBeNull();
    expect(result.current.browserViewerPickerState).toBeNull();
  });

  it("does not let a deferred physical listing overwrite an open archive", async () => {
    const physicalListing = deferred<typeof mockDirectoryListing>();
    vi.mocked(api.listDirectory).mockReturnValueOnce(physicalListing.promise);
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "backup.zip", size: 1 },
      path: "",
      items: [{ name: "inside.txt", path: "inside.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

      page_size: 100,
    });

    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => {
      result.current.applyLocation("conn-1", "");
    });
    await waitFor(() => {
      expect(api.listDirectory).toHaveBeenCalled();
    });

    act(() => {
      result.current.openArchive("backup.zip");
    });
    await waitFor(() => {
      expect(result.current.files.map((file) => file.name)).toEqual(["inside.txt"]);
    });

    await act(async () => {
      physicalListing.resolve(mockDirectoryListing);
      await physicalListing.promise;
    });

    expect(result.current.archiveLocation).toEqual({ providerId: "zip", archivePath: "backup.zip", virtualPath: "" });
    expect(result.current.files.map((file) => file.name)).toEqual(["inside.txt"]);
  });

  it.each([mockDirectoryListing, mockEmptyDirectory])(
    "keeps a loaded directory visible during automatic refreshes ($total entries)",
    async (listing) => {
      vi.mocked(api.listDirectory).mockResolvedValueOnce(listing);
      const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
      act(() => result.current.applyLocation("conn-1", ""));
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.files).toHaveLength(listing.items.length);

      const refresh = deferred<typeof mockDirectoryListing>();
      vi.mocked(api.listDirectory).mockReturnValueOnce(refresh.promise);
      act(() => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" }));

      expect(api.listDirectory).toHaveBeenCalledTimes(2);
      expect(result.current.loading).toBe(false);
      expect(result.current.files).toHaveLength(listing.items.length);

      await act(async () => refresh.resolve(mockDirectoryListing));
      expect(result.current.files).toHaveLength(mockDirectoryListing.items.length);
    }
  );

  it("coalesces changes without aborting the active automatic refresh", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toHaveLength(3));

    vi.useFakeTimers();
    try {
      const refresh = deferred<typeof mockDirectoryListing>();
      vi.mocked(api.listDirectory).mockReturnValueOnce(refresh.promise);
      act(() => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" }));
      const signal = vi.mocked(api.listDirectory).mock.calls.at(-1)?.[2]?.signal;

      act(() => {
        for (let index = 0; index < 20; index++) {
          result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" });
        }
      });
      expect(api.listDirectory).toHaveBeenCalledTimes(2);
      expect(signal?.aborted).toBe(false);
      await act(async () => refresh.resolve(mockDirectoryListing));
      expect(api.listDirectory).toHaveBeenCalledTimes(2);

      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(api.listDirectory).toHaveBeenCalledTimes(3);
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(api.listDirectory).toHaveBeenCalledTimes(3);
      expect(result.current.loading).toBe(false);
    } finally {
      cleanup();
      await act(() => vi.runOnlyPendingTimersAsync());
      vi.useRealTimers();
    }
  });

  it("does not reuse a stale snapshot after navigation cancels its trailing refresh", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toHaveLength(3));

    const snapshot = deferred<typeof mockDirectoryListing>();
    const newEntry = { ...requireTestValue(mockDirectoryListing.items[2]), name: "new-after-snapshot.txt", path: "new-after-snapshot.txt" };
    const freshListing = { ...mockDirectoryListing, items: [...mockDirectoryListing.items, newEntry], total: 4 };
    vi.mocked(api.listDirectory).mockResolvedValue(requireTestValue(freshListing)).mockReturnValueOnce(snapshot.promise);

    vi.useFakeTimers();
    try {
      act(() => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" }));
      act(() => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" }));
      await act(async () => snapshot.resolve(mockDirectoryListing));
      expect(api.listDirectory).toHaveBeenCalledTimes(2);

      await act(async () => result.current.applyLocation("conn-1", "Documents"));
      await act(async () => result.current.applyLocation("conn-1", ""));

      expect(api.listDirectory).toHaveBeenCalledTimes(4);
      expect(result.current.files.map((entry) => entry.name)).toContain(newEntry.name);
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(api.listDirectory).toHaveBeenCalledTimes(4);
    } finally {
      cleanup();
      await act(() => vi.runOnlyPendingTimersAsync());
      vi.useRealTimers();
    }
  });

  it("waits for the initial listing before refreshing changes received while loading", async () => {
    const initialListing = deferred<typeof mockDirectoryListing>();
    const refresh = deferred<typeof mockDirectoryListing>();
    vi.mocked(api.listDirectory).mockReturnValueOnce(initialListing.promise).mockReturnValueOnce(refresh.promise);
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    const initialSignal = requireTestValue(vi.mocked(api.listDirectory).mock.calls[0])[2]?.signal;

    act(() => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" }));
    expect(api.listDirectory).toHaveBeenCalledTimes(1);
    expect(initialSignal?.aborted).toBe(false);
    expect(result.current.loading).toBe(true);

    await act(async () => initialListing.resolve(mockDirectoryListing));
    expect(api.listDirectory).toHaveBeenCalledTimes(2);
    expect(result.current.files).toHaveLength(3);
    expect(result.current.loading).toBe(false);
    await act(async () => refresh.resolve(mockDirectoryListing));
  });

  it("refreshes periodically during continuous notifications instead of postponing the deadline", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toHaveLength(3));

    vi.useFakeTimers();
    try {
      await act(async () => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" }));
      for (let index = 0; index < 10; index++) {
        act(() => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" }));
        await act(async () => vi.advanceTimersByTimeAsync(200));
      }
      expect(api.listDirectory).toHaveBeenCalledTimes(4);
      expect(result.current.loading).toBe(false);
    } finally {
      cleanup();
      await act(() => vi.runOnlyPendingTimersAsync());
      vi.useRealTimers();
    }
  });

  it("performs one trailing refresh after a slow listing without overlapping requests", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toHaveLength(3));

    vi.useFakeTimers();
    try {
      const refresh = deferred<typeof mockDirectoryListing>();
      vi.mocked(api.listDirectory).mockReturnValueOnce(refresh.promise);
      act(() => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" }));
      act(() => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" }));
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(api.listDirectory).toHaveBeenCalledTimes(2);

      await act(async () => refresh.resolve(mockDirectoryListing));
      expect(api.listDirectory).toHaveBeenCalledTimes(3);
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(api.listDirectory).toHaveBeenCalledTimes(3);
    } finally {
      cleanup();
      await act(() => vi.runOnlyPendingTimersAsync());
      vi.useRealTimers();
    }
  });

  it.each(["navigation", "unmount"])("discards queued refreshes on %s", async (action) => {
    const { result, unmount } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toHaveLength(3));

    vi.useFakeTimers();
    try {
      await act(async () => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" }));
      act(() => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" }));
      expect(api.listDirectory).toHaveBeenCalledTimes(2);

      if (action === "navigation") {
        await act(async () => result.current.applyLocation("conn-1", "Documents"));
      } else {
        unmount();
      }
      const callsAfterLeaving = vi.mocked(api.listDirectory).mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(api.listDirectory).toHaveBeenCalledTimes(callsAfterLeaving);
      if (action === "navigation") {
        expect(result.current.currentPath).toBe("Documents");
      }
    } finally {
      cleanup();
      await act(() => vi.runOnlyPendingTimersAsync());
      vi.useRealTimers();
    }
  });

  it.each(["before", "after"])(
    "keeps selection, focus and scroll while automatically refreshing unchanged rows (refresh resolves %s next frame)",
    async (refreshTiming) => {
      const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
      act(() => result.current.applyLocation("conn-1", ""));
      await waitFor(() => expect(result.current.files).toHaveLength(3));
      const { list } = createScrollList(80, 80, 120);
      vi.useFakeTimers();
      try {
        act(() => {
          result.current.listContainerRef(list);
          result.current.parentRef.current = list;
        });
        list.focus();
        act(() => result.current.handleEnd());
        act(() => vi.advanceTimersToNextFrame());
        const focusedIndex = result.current.sortedFiles.length - 1;
        expect(result.current.focusedIndex).toBe(focusedIndex);
        act(() => result.current.handleToggleSelection());
        const selected = new Set(result.current.selectedFiles);
        expect(selected).toEqual(new Set([requireTestValue(result.current.sortedFiles[focusedIndex]).path]));
        list.scrollTop = 40;

        const refresh = deferred<typeof mockDirectoryListing>();
        vi.mocked(api.listDirectory).mockReturnValueOnce(refresh.promise);
        act(() => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" }));
        expect(result.current.loading).toBe(false);
        if (refreshTiming === "after") {
          act(() => vi.advanceTimersToNextFrame());
        }
        await act(async () =>
          refresh.resolve({ ...mockDirectoryListing, items: mockDirectoryListing.items.map((entry) => ({ ...entry })) })
        );
        act(() => vi.advanceTimersToNextFrame());

        expect(result.current.selectedFiles).toEqual(selected);
        expect(result.current.focusedIndex).toBe(focusedIndex);
        expect(list.scrollTop).toBe(40);
      } finally {
        list.remove();
        cleanup();
        await act(() => vi.runOnlyPendingTimersAsync());
        vi.useRealTimers();
      }
    }
  );

  it("keeps the clipped top row in place when a refresh inserts a row above it", async () => {
    const rowHeight = 40;
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));

    const { list, setScrollHeight } = createScrollList(80, 80, 120);
    const scrollToIndex = vi.spyOn(result.current.rowVirtualizer, "scrollToIndex");
    try {
      act(() => {
        result.current.listContainerRef(list);
        result.current.parentRef.current = list;
      });
      list.focus();
      const originalIndex = result.current.sortedFiles.length - 1;
      const activeItem = requireTestValue(result.current.sortedFiles[originalIndex]);
      act(() => result.current.selectItemFromIcon(activeItem, originalIndex, false, false));
      const scrollOffset = 10;
      list.scrollTop = scrollOffset;
      scrollToIndex.mockClear();

      const inserted = { ...activeItem, type: FileType.DIRECTORY, name: "A", path: "A" };
      vi.mocked(api.listDirectory).mockResolvedValueOnce({
        ...mockDirectoryListing,
        items: [inserted, ...mockDirectoryListing.items],
        total: mockDirectoryListing.total + 1,
      });
      act(() => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" }));
      setScrollHeight(160);
      await waitFor(() => expect(result.current.focusedIndex).toBe(originalIndex + 1));
      expect(result.current.sortedFiles[result.current.focusedIndex]?.path).toBe(activeItem.path);
      expect(list.scrollTop).toBe(scrollOffset + rowHeight);
      expect(scrollToIndex).not.toHaveBeenCalled();

      act(() => result.current.handleArrowUp());
      await waitFor(() => expect(result.current.focusedIndex).toBe(originalIndex));
      expect(scrollToIndex).toHaveBeenCalledWith(originalIndex, expect.anything());
    } finally {
      scrollToIndex.mockRestore();
      list.remove();
    }
  });

  describe("focus and viewport during a physical refresh", () => {
    const rowHeight = 32;
    const entries = Array.from({ length: 40 }, (_, index) => {
      const name = `file-${String(index).padStart(2, "0")}.txt`;
      return { ...requireTestValue(mockDirectoryListing.items[2]), name, path: name };
    });
    const leading = { ...requireTestValue(entries[0]), name: "earlier.txt", path: "earlier.txt" };
    const listing = (items: typeof entries) => ({ ...mockDirectoryListing, items, total: items.length });

    async function openList(height = 160, clientHeight = height) {
      vi.mocked(api.listDirectory).mockResolvedValueOnce(listing(entries));
      const { result, rerender, unmount } = renderHook(
        ({ size }) => useFileBrowserPane({ rowHeight: size, connections: mockConnections }),
        { wrapper, initialProps: { size: rowHeight } }
      );
      act(() => result.current.applyLocation("conn-1", ""));
      await waitFor(() => expect(result.current.files).toEqual(entries));
      const geometry = createScrollList(height, clientHeight, entries.length * rowHeight);
      act(() => {
        result.current.parentRef.current = geometry.list;
        result.current.listContainerRef(geometry.list);
      });
      geometry.list.focus();
      const { rowVirtualizer } = result.current;
      const scrollToIndex = vi.spyOn(rowVirtualizer, "scrollToIndex");
      const cancelScroll = vi.spyOn(rowVirtualizer, "cancelScroll");
      const refresh = (next: typeof entries) => {
        vi.mocked(api.listDirectory).mockResolvedValueOnce(listing(next));
        return result.current.reloadCurrentLocation({ forceRefresh: true, preserveVisibleContent: true });
      };
      const close = () => {
        unmount();
        geometry.list.remove();
        vi.useRealTimers();
      };
      return {
        ...geometry,
        result,
        close,
        rowVirtualizer,
        scrollToIndex,
        cancelScroll,
        refresh,
        setRowHeight: (size: number) => rerender({ size }),
      };
    }

    it.each([160, 20])("reveals queued End with a %d px viewport", async (height) => {
      const { result, list, close, refresh, setScrollHeight, scrollToIndex } = await openList(height);
      vi.useFakeTimers();
      try {
        act(() => result.current.handleEnd());
        expect(result.current.focusedIndex).toBe(0);
        const next = [leading, ...entries];
        await act(async () => {
          const done = refresh(next);
          setScrollHeight(next.length * rowHeight);
          await done;
        });
        const offset = next.length * rowHeight - Math.max(rowHeight, height);
        expect(list.scrollTop).toBe(offset);
        expect(result.current.sortedFiles[result.current.focusedIndex]).toEqual(entries.at(-1));
        act(() => vi.advanceTimersToNextFrame());
        expect(list.scrollTop).toBe(offset);
        expect(scrollToIndex).not.toHaveBeenCalled();
      } finally {
        close();
      }
    });

    it.each(["none", "queued", "dispatched"] as const)("does not reveal off-screen Home after %s End", async (stage) => {
      const { result, list, close, refresh, scrollToIndex } = await openList();
      vi.useFakeTimers();
      try {
        list.scrollTop = 300;
        act(() => {
          if (stage !== "none") result.current.handleEnd();
          if (stage === "dispatched") vi.advanceTimersToNextFrame();
          expect(result.current.focusedIndex).toBe(0);
          result.current.handleHome();
        });
        await act(async () => refresh(entries));
        act(() => vi.advanceTimersToNextFrame());
        expect(result.current.focusedIndex).toBe(0);
        expect(list.scrollTop).toBe(300);
        expect(scrollToIndex).not.toHaveBeenCalled();
      } finally {
        close();
      }
    });

    it("does not reveal off-screen Home when refresh captures the cancellation before it commits", async () => {
      const { result, list, close, refresh, scrollToIndex, write } = await openList();
      vi.useFakeTimers();
      try {
        const offset = 300;
        list.scrollTop = offset;
        write.mockClear();
        const before = result.current.sortedFiles;
        await act(async () => {
          result.current.handleEnd();
          vi.advanceTimersToNextFrame();
          result.current.handleHome();
          await refresh(entries);
          expect(result.current.sortedFiles).toBe(before);
          expect(result.current.focusedIndex).toBe(0);
        });
        act(() => vi.advanceTimersToNextFrame());
        expect(result.current.focusedIndex).toBe(0);
        expect(list.scrollTop).toBe(offset);
        expect(write).not.toHaveBeenCalled();
        expect(scrollToIndex).not.toHaveBeenCalled();
      } finally {
        close();
      }
    });

    it.each(["tab switch", "immediate row selection"] as const)("discards a queued End on %s", async (change) => {
      const { result, close, scrollToIndex } = await openList();
      vi.useFakeTimers();
      try {
        const first = requireTestValue(entries[0]);
        const sourceTab = result.current.selectedTabId;
        await act(async () => {
          result.current.handleEnd();
          if (change === "tab switch") result.current.createTab({ focusList: false });
          else result.current.selectItem(first, 0);
        });
        act(() => vi.advanceTimersToNextFrame());
        expect(result.current.focusedIndex).toBe(0);
        if (change === "tab switch") {
          await act(async () => {
            result.current.selectTab(sourceTab, { focusList: false });
          });
          expect(result.current.focusedIndex).toBe(0);
        }
        expect(scrollToIndex).not.toHaveBeenCalledWith(entries.length - 1, expect.anything());
      } finally {
        close();
      }
    });

    it.each(
      [false, true].flatMap((dispatched) => [false, true].flatMap((select) => [false, true].map((up) => ({ dispatched, select, up }))))
    )("uses the logical source row for an arrow move ($dispatched sent, $select select, $up up)", async ({ dispatched, select, up }) => {
      const { result, close, scrollToIndex } = await openList();
      vi.useFakeTimers();
      try {
        if (!up) {
          act(() => result.current.handleEnd());
          act(() => vi.advanceTimersToNextFrame());
          expect(result.current.focusedIndex).toBe(entries.length - 1);
        }
        scrollToIndex.mockClear();
        act(() => {
          if (up) result.current.handleEnd();
          else result.current.handleHome();
          if (dispatched) vi.advanceTimersToNextFrame();
          expect(result.current.focusedIndex).toBe(up ? 0 : entries.length - 1);
          if (select) {
            if (up) result.current.handleSelectUp();
            else result.current.handleSelectDown();
          } else if (up) result.current.handleArrowUp();
          else result.current.handleNavigateDown();
        });
        act(() => vi.advanceTimersToNextFrame());
        const index = up ? entries.length - 2 : 1;
        expect(result.current.focusedIndex).toBe(index);
        expect(scrollToIndex).toHaveBeenCalledExactlyOnceWith(index, expect.anything());
        const source = requireTestValue(up ? entries.at(-1) : entries[0]);
        expect(result.current.selectedFiles).toEqual(new Set(select ? [source.path] : []));
      } finally {
        close();
      }
    });

    it.each(["scroll", "PageDown", "PageDown unchanged", "PageDown then scroll", "queued End", "dispatched End"] as const)(
      "gives newer %s priority after the response but before React commits",
      async (input) => {
        const { result, list, close, refresh, setScrollHeight, scrollToIndex, cancelScroll, write, rowVirtualizer } = await openList();
        vi.useFakeTimers();
        try {
          list.scrollTop = 64;
          act(() => {
            list.dispatchEvent(new Event("scroll"));
          });
          const next =
            input === "PageDown unchanged" ? [...entries, { ...leading, name: "zz.txt", path: "zz.txt" }] : [leading, ...entries];
          await act(async () => {
            await refresh(next);
            expect(result.current.sortedFiles).toEqual(entries);
            if (input.startsWith("PageDown")) result.current.handlePageDown();
            if (input === "scroll" || input === "PageDown then scroll") list.scrollTop = 272;
            if (input.endsWith("End")) result.current.handleEnd();
            if (input === "dispatched End") vi.advanceTimersToNextFrame();
            setScrollHeight(next.length * rowHeight);
            write.mockClear();
          });
          expect(cancelScroll).not.toHaveBeenCalled();
          if (input === "scroll" || input === "PageDown then scroll") {
            expect(list.scrollTop).toBe(272);
            expect(write).not.toHaveBeenCalled();
            expect(rowVirtualizer.scrollOffset).not.toBe(272);
            expect(result.current.sortedFiles[result.current.focusedIndex]).toEqual(entries[input === "scroll" ? 0 : 10]);
            expect(scrollToIndex.mock.calls.map(([index]) => index)).toEqual(input === "scroll" ? [] : [10]);
          } else if (input === "PageDown" || input === "PageDown unchanged") {
            expect(result.current.sortedFiles[result.current.focusedIndex]).toEqual(entries[10]);
            const commands =
              input === "PageDown"
                ? [
                    [10, { align: "end" }],
                    [11, { align: "end" }],
                  ]
                : [[10, { align: "end" }]];
            expect(scrollToIndex.mock.calls).toEqual(commands);
          } else {
            act(() => vi.advanceTimersToNextFrame());
            expect(result.current.sortedFiles[result.current.focusedIndex]).toEqual(entries.at(-1));
            expect(scrollToIndex).toHaveBeenCalledExactlyOnceWith(entries.length, { align: "end" });
          }
        } finally {
          close();
        }
      }
    );

    it.each(["queued", "dispatched"] as const)("reveals a %s arrow target that remaps to the committed index", async (stage) => {
      const { result, list, close, refresh, setScrollHeight, scrollToIndex } = await openList();
      vi.useFakeTimers();
      try {
        const index = 10;
        const previousFile = requireTestValue(entries[index]);
        const targetFile = requireTestValue(entries[index + 1]);
        act(() => result.current.selectItem(previousFile, index));
        act(() => {
          list.scrollTop = (index + 8) * rowHeight;
          list.dispatchEvent(new Event("scroll"));
        });
        scrollToIndex.mockClear();
        const next = entries.slice(1);
        await act(async () => {
          await refresh(next);
          expect(result.current.sortedFiles[index]).toEqual(previousFile);
          result.current.handleNavigateDown();
          if (stage === "dispatched") vi.advanceTimersToNextFrame();
          expect(result.current.focusedIndex).toBe(index);
          setScrollHeight(next.length * rowHeight);
        });
        act(() => vi.advanceTimersToNextFrame());
        expect(result.current.focusedIndex).toBe(index);
        expect(result.current.sortedFiles[index]).toEqual(targetFile);
        expect(scrollToIndex).toHaveBeenCalledExactlyOnceWith(index, { align: "auto" });
        expect(list.scrollTop).toBe(index * rowHeight);
      } finally {
        close();
      }
    });

    it.each(["before the frame", "after the frame", "before another refresh"] as const)(
      "keeps newer manual scroll %s of a remapped move",
      async (timing) => {
        const { result, list, close, refresh, setScrollHeight, scrollToIndex, write } = await openList();
        vi.useFakeTimers();
        try {
          const index = 10;
          const target = entries[index + 2];
          act(() => result.current.selectItem(requireTestValue(entries[index]), index));
          const next = entries.slice(1);
          await act(async () => {
            await refresh(next);
            result.current.handleNavigateDown();
            result.current.handleNavigateDown();
            setScrollHeight(next.length * rowHeight);
          });
          expect(result.current.focusedIndex).toBe(index);
          scrollToIndex.mockClear();

          const manualOffset = 24 * rowHeight;
          if (timing === "before another refresh") {
            list.scrollTop = manualOffset;
            write.mockClear();
            await act(async () => refresh(next));
          } else {
            act(() => {
              if (timing === "after the frame") vi.advanceTimersToNextFrame();
              list.scrollTop = manualOffset;
              if (timing === "before the frame") list.dispatchEvent(new Event("scroll"));
              write.mockClear();
              expect(result.current.focusedIndex).toBe(index);
            });
          }
          act(() => vi.advanceTimersToNextFrame());
          expect(result.current.sortedFiles[result.current.focusedIndex]).toEqual(target);
          expect(list.scrollTop).toBe(manualOffset);
          expect(scrollToIndex).not.toHaveBeenCalled();
          expect(write).not.toHaveBeenCalled();
        } finally {
          close();
        }
      }
    );

    it.each([
      { dispatched: false, lastInput: "End" },
      { dispatched: true, lastInput: "End" },
      { dispatched: true, lastInput: "scroll" },
    ] as const)("gives the last input priority when End repeats ($dispatched sent, $lastInput last)", async ({ dispatched, lastInput }) => {
      const { result, list, close, refresh, setScrollHeight, scrollToIndex } = await openList();
      vi.useFakeTimers();
      try {
        const next = entries.slice(1);
        await act(async () => {
          await refresh(next);
          result.current.handleEnd();
          setScrollHeight(next.length * rowHeight);
        });
        const manualOffset = 24 * rowHeight;
        act(() => {
          if (dispatched) vi.advanceTimersToNextFrame();
          list.scrollTop = manualOffset / 2;
          if (dispatched) list.dispatchEvent(new Event("scroll"));
          result.current.handleEnd();
          if (lastInput === "scroll") list.scrollTop = manualOffset;
          expect(result.current.focusedIndex).toBe(0);
        });
        act(() => vi.advanceTimersToNextFrame());

        expect(result.current.sortedFiles[result.current.focusedIndex]).toEqual(entries.at(-1));
        if (lastInput === "End") {
          expect(scrollToIndex).toHaveBeenCalledExactlyOnceWith(next.length - 1, { align: "end" });
          expect(list.scrollTop).toBe(list.scrollHeight - list.clientHeight);
        } else {
          expect(scrollToIndex).not.toHaveBeenCalled();
          expect(list.scrollTop).toBe(manualOffset);
        }
      } finally {
        close();
      }
    });

    it.each([true, false])("only reveals a replacement at the committed index when the file changed (%s)", async (fileChanged) => {
      const { result, list, close, refresh, setScrollHeight, scrollToIndex } = await openList();
      vi.useFakeTimers();
      try {
        const index = 10;
        const previousFile = requireTestValue(entries[index]);
        act(() => result.current.selectItem(previousFile, index));
        const offset = 24 * rowHeight;
        act(() => {
          list.scrollTop = offset;
          list.dispatchEvent(new Event("scroll"));
        });
        const removed = fileChanged ? 0 : index + 1;
        const next = entries.filter((_, i) => i !== removed);
        await act(async () => {
          await refresh(next);
          result.current.handleNavigateDown();
          result.current.handleNavigateDown();
          setScrollHeight(next.length * rowHeight);
        });
        expect(result.current.focusedIndex).toBe(index);
        expect(result.current.sortedFiles[index]).toEqual(fileChanged ? entries[index + 1] : previousFile);
        scrollToIndex.mockClear();
        act(() => result.current.handleArrowUp());
        act(() => vi.advanceTimersToNextFrame());

        expect(result.current.focusedIndex).toBe(index);
        if (fileChanged) expect(scrollToIndex).toHaveBeenCalledExactlyOnceWith(index, { align: "auto" });
        else expect(scrollToIndex).not.toHaveBeenCalled();
        expect(list.scrollTop).toBe(fileChanged ? index * rowHeight : offset);
      } finally {
        close();
      }
    });

    it("keeps the same fraction of the top row clipped when the row height changes with the listing", async () => {
      const height = 320;
      const { list, close, refresh, setRowHeight, setScrollHeight, scrollToIndex } = await openList(height);
      try {
        vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, height));
        const anchor = 16;
        list.scrollTop = (anchor + 0.25) * rowHeight;
        const next = [leading, ...entries];
        const newRowHeight = 40;
        await act(async () => {
          await refresh(next);
          setScrollHeight(next.length * newRowHeight);
          setRowHeight(newRowHeight);
        });
        expect(list.scrollTop).toBe((anchor + 1.25) * newRowHeight);
        expect(scrollToIndex).not.toHaveBeenCalled();
      } finally {
        close();
      }
    });

    it("uses fractional viewport height to reveal a row that was fully visible", async () => {
      const { result, list, close, refresh, setScrollHeight } = await openList(520.4, 520);
      try {
        act(() => result.current.selectItem(requireTestValue(entries[16]), 16));
        list.scrollTop = 23.6;
        const next = entries.slice(16);
        await act(async () => {
          const done = refresh(next);
          setScrollHeight(next.length * rowHeight);
          await done;
        });
        expect(list.scrollTop).toBe(0);
        expect(result.current.focusedIndex).toBe(0);
      } finally {
        close();
      }
    });

    it.each([160, 161])(
      "keeps the fractional limit with a rounded %d px clientHeight and reports a browser clamp without a write",
      async (clientHeight) => {
        const { list, close, refresh, setScrollHeight, write, rowVirtualizer, cancelScroll } = await openList(160.4, clientHeight);
        try {
          list.scrollTop = list.scrollHeight;
          const maximum = list.scrollTop;
          expect(Number.isInteger(maximum)).toBe(false);
          act(() => {
            list.dispatchEvent(new Event("scroll"));
          });
          write.mockClear();
          for (let i = 0; i < 2; i++) {
            await act(async () => refresh(entries));
            expect(list.scrollTop).toBe(maximum);
          }
          const next = entries.slice(0, 20);
          await act(async () => {
            await refresh(next);
            setScrollHeight(next.length * rowHeight);
            expect(rowVirtualizer.scrollOffset).toBe(maximum);
          });
          expect(list.scrollTop).toBeCloseTo(479.6);
          expect(rowVirtualizer.scrollOffset).toBe(list.scrollTop);
          expect(write).not.toHaveBeenCalled();
          expect(cancelScroll).toHaveBeenCalledTimes(3);
        } finally {
          close();
        }
      }
    );
  });

  it("reloads an open archive when its physical parent directory changes", async () => {
    const archive = { name: "backup.zip", path: "backup.zip", type: FileType.FILE, is_readable: true, is_hidden: false };
    vi.mocked(api.listArchiveDirectory)
      .mockResolvedValueOnce({
        archive: { path: "Archives/backup.zip", size: 1 },
        path: "",
        items: [{ name: "before.txt", path: "before.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

        page_size: 100,
      })
      .mockResolvedValueOnce({
        archive: { path: "Archives/backup.zip", size: 1 },
        path: "",
        items: [{ name: "after.txt", path: "after.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

        page_size: 100,
      });

    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => {
      result.current.applyLocation("conn-1", "Archives");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });
    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.files.map((file) => file.name)).toEqual(["before.txt"]);
    });

    act(() => {
      result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "Archives" });
    });
    await waitFor(() => {
      expect(result.current.files.map((file) => file.name)).toEqual(["after.txt"]);
    });
  });

  it("reloads an open root archive when its root directory changes", async () => {
    vi.mocked(api.listArchiveDirectory)
      .mockResolvedValueOnce({
        archive: { path: "backup.zip", size: 1 },
        path: "",
        items: [{ name: "before.txt", path: "before.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

        page_size: 100,
      })
      .mockResolvedValueOnce({
        archive: { path: "backup.zip", size: 1 },
        path: "",
        items: [{ name: "after.txt", path: "after.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

        page_size: 100,
      });

    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => {
      result.current.applyLocation("conn-1", "");
      result.current.openArchive("backup.zip");
    });
    await waitFor(() => {
      expect(result.current.files.map((file) => file.name)).toEqual(["before.txt"]);
    });

    act(() => {
      result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" });
    });
    await waitFor(() => {
      expect(result.current.files.map((file) => file.name)).toEqual(["after.txt"]);
    });
  });

  it.each([
    ["blocked", "This archive member is encrypted."],
    ["unavailable", "Sambee does not support this member's compression method."],
  ] as const)("explains why a %s archive member cannot be previewed", async (state, message) => {
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "backup.zip", size: 1 },
      path: "",
      items: [{ name: "notes.txt", path: "notes.txt", type: FileType.FILE, state, is_hidden: false }],
      page_size: 100,
    });
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.connectionId).toBe("conn-1"));
    act(() => result.current.openArchive("backup.zip"));
    await waitFor(() => expect(result.current.files).toHaveLength(1));
    act(() => result.current.handleOpenFileForFile(requireTestValue(result.current.files[0]), 0));
    expect(result.current.error).toContain(message);
  });

  it("exits an archive before switching connections", async () => {
    const archive = { name: "backup.zip", path: "backup.zip", type: FileType.FILE, is_readable: true, is_hidden: false };
    const otherConnection = { ...requireTestValue(mockConnections[0]), id: "conn-2", name: "Other Server", slug: "other-server" };
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "Archives/backup.zip", size: 1 },
      path: "",
      items: [{ name: "notes.txt", path: "notes.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

      page_size: 100,
    });

    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: [...mockConnections, otherConnection] }), {
      wrapper,
    });
    act(() => {
      result.current.applyLocation("conn-1", "Archives");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });
    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.archiveLocation).not.toBeNull();
    });

    act(() => {
      result.current.handleConnectionChange("conn-2");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-2");
      expect(result.current.currentPath).toBe("");
      expect(result.current.archiveLocation).toBeNull();
    });
    expect(vi.mocked(api.listArchiveDirectory).mock.calls.every(([connectionId]) => connectionId === "conn-1")).toBe(true);
  });

  it("closes an archive picker when a refreshed member is no longer readable", async () => {
    const archive = { name: "backup.zip", path: "backup.zip", type: FileType.FILE, is_readable: true, is_hidden: false };
    vi.mocked(api.listArchiveDirectory)
      .mockResolvedValueOnce({
        archive: { path: "Archives/backup.zip", size: 1 },
        path: "",
        items: [{ name: "notes.txt", path: "notes.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

        page_size: 100,
      })
      .mockResolvedValueOnce({
        archive: { path: "Archives/backup.zip", size: 1 },
        path: "",
        items: [{ name: "notes.txt", path: "notes.txt", type: FileType.FILE, state: "blocked", is_hidden: false }],

        page_size: 100,
      });

    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => {
      result.current.applyLocation("conn-1", "Archives");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });
    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.archiveLocation).toEqual({ providerId: "zip", archivePath: "Archives/backup.zip", virtualPath: "" });
      expect(result.current.files.map((file) => file.name)).toEqual(["notes.txt"]);
    });
    act(() => {
      result.current.handleOpenFileForFile(result.current.files[0]!, 0, "force-viewer-picker");
    });
    await waitFor(() => {
      expect(result.current.browserViewerPickerState).not.toBeNull();
    });

    act(() => {
      result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "Archives" });
    });
    await waitFor(() => {
      expect(result.current.files[0]?.is_readable).toBe(false);
      expect(result.current.browserViewerPickerState).toBeNull();
    });
  });

  it("does not open physical mutation dialogs while viewing archive entries", async () => {
    const archive = {
      name: "backup.zip",
      path: "backup.zip",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "backup.zip", size: 1 },
      path: "",
      items: [{ name: "report.txt", path: "report.txt", type: FileType.FILE, state: "readable", is_hidden: false }],

      page_size: 100,
    });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("conn-1", "");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });

    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.archiveLocation).not.toBeNull();
    });

    act(() => {
      result.current.handleDeleteRequest({ requireListFocus: false });
      result.current.handleRenameRequest({ requireListFocus: false });
      result.current.handleNewDirectoryRequest();
      result.current.handleNewFileRequest();
    });

    expect(result.current.deleteDialogOpen).toBe(false);
    expect(result.current.renameDialogOpen).toBe(false);
    expect(result.current.createDialogOpen).toBe(false);
  });

  it("opens archive images in the standard viewer", async () => {
    const archive = {
      name: "backup.zip",
      path: "backup.zip",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "backup.zip", size: 1 },
      path: "",
      items: [{ name: "inside.png", path: "images/inside.png", type: FileType.FILE, state: "readable", is_hidden: false }],

      page_size: 100,
    });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("conn-1", "");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });
    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.files).toHaveLength(1);
    });

    act(() => {
      result.current.handleFileClick(result.current.files[0]!);
    });

    await waitFor(() => {
      expect(result.current.viewInfo).toMatchObject({
        path: "images/inside.png",
        viewerId: "image",
        virtualSource: {
          kind: "virtual",
          location: { providerId: "zip", source: { path: "backup.zip" } },
        },
        images: ["images/inside.png"],
        currentIndex: 0,
      });
    });
  });

  it.each([
    ["inside.pdf", "pdf", "docs/inside.pdf", "application/pdf"],
    ["readme.md", "markdown", "docs/readme.md", "text/markdown"],
    ["notes.txt", "text", "docs/notes.txt", "text/plain"],
  ] as const)("routes virtual %s members through the %s viewer", async (name, viewerId, path, mimeType) => {
    const archive = {
      name: "backup.zip",
      path: "backup.zip",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "backup.zip", size: 1 },
      path: "",
      items: [{ name, path, type: FileType.FILE, state: "readable", is_hidden: false }],

      page_size: 100,
    });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("conn-1", "");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });
    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.files).toHaveLength(1);
    });

    act(() => {
      result.current.handleFileClick(result.current.files[0]!);
    });

    await waitFor(() => {
      expect(result.current.viewInfo).toMatchObject({
        path,
        mimeType,
        viewerId,
        virtualSource: {
          kind: "virtual",
          location: { providerId: "zip", source: { path: "backup.zip" } },
        },
      });
    });
  });

  it("opens the Sambee viewer picker for an unknown archive member without downloading it", async () => {
    const archive = {
      name: "backup.zip",
      path: "backup.zip",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "backup.zip", size: 1 },
      path: "",
      items: [{ name: "inside.sss", path: "files/inside.sss", type: FileType.FILE, state: "readable", is_hidden: false }],

      page_size: 100,
    });

    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => {
      result.current.applyLocation("conn-1", "");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });
    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.files).toHaveLength(1);
    });

    act(() => {
      result.current.handleFileClick(result.current.files[0]!);
    });

    await waitFor(() => {
      expect(result.current.browserViewerPickerState).toMatchObject({
        filePath: "files/inside.sss",
        showNativeOption: false,
        virtualSource: { kind: "virtual", path: "files/inside.sss" },
      });
    });
    expect(api.getArchiveMember).not.toHaveBeenCalled();
  });

  it("does not activate nested archive members in a Sambee viewer", async () => {
    const archive = {
      name: "backup.zip",
      path: "backup.zip",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "backup.zip", size: 1 },
      path: "",
      items: [{ name: "nested.zip", path: "archives/nested.zip", type: FileType.FILE, state: "readable", is_hidden: false }],

      page_size: 100,
    });

    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => {
      result.current.applyLocation("conn-1", "");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });
    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.files).toHaveLength(1);
    });

    act(() => {
      result.current.handleFileClick(result.current.files[0]!);
      result.current.handleOpenFileForFile(result.current.files[0]!, 0, "force-viewer-picker");
    });

    expect(getPreferredViewerId).not.toHaveBeenCalled();
    expect(result.current.viewInfo).toBeNull();
    expect(result.current.browserViewerPickerState).toBeNull();
    expect(api.getArchiveMember).not.toHaveBeenCalled();
  });

  it("preserves a virtual source through viewer selection and reuses the saved preference", async () => {
    const archive = {
      name: "backup.zip",
      path: "backup.zip",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "backup.zip", size: 1 },
      path: "",
      items: [{ name: "readme.md", path: "docs/readme.md", type: FileType.FILE, state: "readable", is_hidden: false }],

      page_size: 100,
    });
    vi.mocked(getPreferredViewerId).mockResolvedValueOnce(null).mockResolvedValueOnce("text");

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("conn-1", "");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });
    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.files).toHaveLength(1);
    });

    act(() => {
      result.current.handleOpenFileForFile(result.current.files[0]!, 0, "force-viewer-picker");
    });
    await waitFor(() => {
      expect(result.current.browserViewerPickerState).toMatchObject({
        filePath: "docs/readme.md",
        showNativeOption: false,
        virtualSource: {
          kind: "virtual",
          location: { providerId: "zip", source: { path: "backup.zip" } },
        },
      });
    });

    await act(async () => {
      await result.current.confirmBrowserViewerPicker({ viewerId: "text", rememberSelection: true });
    });
    expect(setPreferredViewerId).toHaveBeenCalledWith("readme.md", "text/markdown", "text");
    expect(result.current.viewInfo).toMatchObject({
      path: "docs/readme.md",
      viewerId: "text",
      virtualSource: { kind: "virtual" },
    });

    act(() => {
      result.current.setViewInfo(null);
      result.current.handleFileClick(result.current.files[0]!);
    });
    await waitFor(() => {
      expect(result.current.viewInfo).toMatchObject({ viewerId: "text", virtualSource: { kind: "virtual" } });
    });
  });

  it("keeps the viewer picker open when saving a remembered selection fails", async () => {
    const archive = { name: "backup.zip", path: "backup.zip", type: FileType.FILE, is_readable: true, is_hidden: false };
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "backup.zip", size: 1 },
      path: "",
      items: [{ name: "readme.md", path: "docs/readme.md", type: FileType.FILE, state: "readable", is_hidden: false }],

      page_size: 100,
    });
    vi.mocked(getPreferredViewerId).mockResolvedValue(null);
    vi.mocked(setPreferredViewerId).mockRejectedValue(new Error("Unable to save viewer preference."));

    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => {
      result.current.applyLocation("conn-1", "");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });
    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.files).toHaveLength(1);
    });
    act(() => {
      result.current.handleOpenFileForFile(result.current.files[0]!, 0, "force-viewer-picker");
    });
    await waitFor(() => {
      expect(result.current.browserViewerPickerState).not.toBeNull();
    });

    await act(async () => {
      await result.current.confirmBrowserViewerPicker({ viewerId: "text", rememberSelection: true });
    });

    expect(result.current.browserViewerPickerState).toMatchObject({ saving: false, saveError: "Unable to save viewer preference." });
    expect(result.current.viewInfo).toBeNull();

    await act(async () => {
      await result.current.confirmBrowserViewerPicker({ viewerId: "text", rememberSelection: false });
    });

    expect(result.current.browserViewerPickerState).toBeNull();
    expect(result.current.viewInfo).toMatchObject({ path: "docs/readme.md", viewerId: "text", virtualSource: { kind: "virtual" } });
  });

  it("extends an open virtual image gallery when another archive page loads", async () => {
    const archive = {
      name: "backup.zip",
      path: "backup.zip",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    vi.mocked(api.listArchiveDirectory)
      .mockResolvedValueOnce({
        archive: { path: "backup.zip", size: 1 },
        path: "",
        items: [{ name: "first.png", path: "images/first.png", type: FileType.FILE, state: "readable", is_hidden: false }],

        page_size: 1,
        next_cursor: "page-two",
      })
      .mockResolvedValueOnce({
        archive: { path: "backup.zip", size: 1 },
        path: "",
        items: [{ name: "second.png", path: "images/second.png", type: FileType.FILE, state: "readable", is_hidden: false }],

        page_size: 1,
        next_cursor: null,
      });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("conn-1", "");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });
    act(() => {
      result.current.handleOpenFileForFile(archive, 0);
    });
    await waitFor(() => {
      expect(result.current.files).toHaveLength(1);
    });
    act(() => {
      result.current.handleFileClick(result.current.files[0]!);
    });
    await waitFor(() => {
      expect(result.current.viewInfo?.images).toEqual(["images/first.png"]);
    });
    expect(result.current.imageFiles).toEqual(["images/first.png"]);

    act(() => {
      result.current.loadMoreArchive();
    });
    await waitFor(() => {
      expect(result.current.viewInfo?.images).toEqual(["images/first.png", "images/second.png"]);
    });
    expect(result.current.archiveHasMore).toBe(false);
    expect(result.current.imageFiles).toEqual(["images/first.png", "images/second.png"]);
  });

  it("opens the resolved local file rather than its link source", async () => {
    const localConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    const link = {
      name: "Report.lnk",
      path: "Report.lnk",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    vi.mocked(api.resolveLocalActivation).mockResolvedValue({
      drive_id: "d",
      path: "Reports/quarterly.pdf",
      item: {
        name: "quarterly.pdf",
        path: "Reports/quarterly.pdf",
        type: FileType.FILE,
        mime_type: "application/pdf",
        is_readable: true,
        is_hidden: false,
      },
    });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localConnection],
          storageRegistry: createLocalStorageRegistry() as never,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("local-drive:c", "Links");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("local-drive:c");
    });
    act(() => {
      result.current.handleOpenFileForFile(link, 0);
    });

    await waitFor(() => {
      expect(result.current.viewInfo).toMatchObject({
        connectionId: "local-drive:d",
        path: "Reports/quarterly.pdf",
        mimeType: "application/pdf",
      });
    });
  });

  it.each([
    ["associated-native-app", false],
    ["force-native-picker", true],
  ] as const)("opens a clicked local link target with %s", async (mode, forcePicker) => {
    const localConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    const link = {
      name: "Report.lnk",
      path: "Report.lnk",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    vi.mocked(api.resolveLocalActivation).mockResolvedValue({
      drive_id: "d",
      path: "Reports/quarterly.docx",
      item: {
        name: "quarterly.docx",
        path: "Reports/quarterly.docx",
        type: FileType.FILE,
        is_readable: true,
        is_hidden: false,
      },
    });
    vi.mocked(api.openLocalFile).mockResolvedValue();

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localConnection],
          storageRegistry: createLocalStorageRegistry() as never,
          isCompanionPaired: true,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("local-drive:c", "Links");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("local-drive:c");
    });
    act(() => result.current.handleFileClick(link, 0, mode));

    await waitFor(() =>
      expect(api.openLocalFile).toHaveBeenCalledExactlyOnceWith("local-drive:d", "Reports/quarterly.docx", { forcePicker })
    );
    expect(result.current.viewInfo).toBeNull();
  });

  it.each([
    ["associated-native-app", false],
    ["force-native-picker", true],
  ] as const)("opens a clicked SMB archive file with %s but does not launch its member", async (mode, forcePicker) => {
    setCompanionDesktopPlatformForTesting("windows");
    const archive = { name: "backup.zip", path: "Archives/backup.zip", type: FileType.FILE, is_readable: true, is_hidden: false };
    vi.mocked(api.listDirectory).mockResolvedValue({ path: "Archives", total: 1, items: [archive] });
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: archive.path, size: 1 },
      path: "",
      items: [{ name: "notes.txt", path: "notes.txt", type: FileType.FILE, state: "readable", is_hidden: false }],
      page_size: 100,
    });
    vi.mocked(api.getCompanionUri).mockResolvedValue("sambee://open?token=opaque&nativeEditContract=1&mode=automatic-sync");
    const dispatch = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
          storageRegistry: createSmbStorageRegistry(),
          isCompanionPaired: true,
          nativeSmbEditCapability: { state: "supported", contractVersion: 1, reason: "Supported" },
        }),
      { wrapper }
    );
    act(() => result.current.applyLocation("conn-1", "Archives"));
    await waitFor(() => expect(result.current.sortedFiles[0]?.name).toBe("backup.zip"));
    const row = requireTestValue(result.current.sortedFiles[0]);
    act(() => result.current.handleFileClick(row, 0, mode));

    await waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    expect(api.getCompanionUri).toHaveBeenCalledExactlyOnceWith("conn-1", archive.path, expect.any(String), { forcePicker });
    expect(result.current.archiveLocation).toBeNull();
    expect(api.listArchiveDirectory).not.toHaveBeenCalled();

    act(() => result.current.handleFileClick(row, 0, "force-viewer-picker"));
    await waitFor(() => expect(result.current.sortedFiles[0]?.name).toBe("notes.txt"));
    expect(result.current.browserViewerPickerState).toBeNull();
    act(() => result.current.handleFileClick(requireTestValue(result.current.sortedFiles[0]), 0, mode));
    expect(result.current.notification?.message).toMatch(/extract it from the archive first/i);
    expect(api.getCompanionUri).toHaveBeenCalledTimes(1);
    expect(result.current.viewInfo).toBeNull();
  });

  it("reports SMB success only after dispatching the obtained Companion URI", async () => {
    setCompanionDesktopPlatformForTesting("windows");
    vi.mocked(api.getCompanionUri).mockResolvedValue("sambee://open?token=opaque&nativeEditContract=1&mode=automatic-sync");
    const dispatch = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const feedback = vi.fn();
    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
          storageRegistry: createSmbStorageRegistry(),
          isCompanionPaired: true,
          nativeSmbEditCapability: { state: "supported", contractVersion: 1, reason: "Supported" },
          onCompanionNativeOpenFeedback: feedback,
        }),
      { wrapper }
    );

    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.sortedFiles).toHaveLength(3));
    const file = result.current.sortedFiles.find((candidate) => candidate.type === FileType.FILE);
    expect(file).toBeDefined();
    await act(async () => result.current.handleOpenInAppForFile(requireTestValue(file), 2));

    expect(api.getCompanionUri).toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(feedback).toHaveBeenCalledWith({ kind: "success" });
  });

  it("reports the actual SMB launch reason without a pane-level manual fallback", async () => {
    setCompanionDesktopPlatformForTesting("windows");
    vi.mocked(api.getCompanionUri).mockRejectedValue(new Error("The Sambee server requires a native-edit contract update."));
    const feedback = vi.fn();
    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
          storageRegistry: createSmbStorageRegistry(),
          isCompanionPaired: true,
          nativeSmbEditCapability: { state: "supported", contractVersion: 1, reason: "Supported" },
          onCompanionNativeOpenFeedback: feedback,
        }),
      { wrapper }
    );
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.sortedFiles).toHaveLength(3));
    const file = requireTestValue(result.current.sortedFiles.find((candidate) => candidate.type === FileType.FILE));

    await act(async () => result.current.handleOpenInAppForFile(file, 2));

    expect(feedback).toHaveBeenCalledWith({
      kind: "error",
      reason: "The Sambee server requires a native-edit contract update.",
    });
    expect(result.current.notification).toBeNull();
  });

  it("uses the exact actionable message for a direct unsupported-platform SMB invocation", async () => {
    setCompanionDesktopPlatformForTesting("macos");
    const feedback = vi.fn();
    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
          storageRegistry: createSmbStorageRegistry(),
          isCompanionPaired: true,
          nativeSmbEditCapability: { state: "supported", contractVersion: 1, reason: "Supported" },
          onCompanionNativeOpenFeedback: feedback,
        }),
      { wrapper }
    );
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.sortedFiles).toHaveLength(3));
    const file = requireTestValue(result.current.sortedFiles.find((candidate) => candidate.type === FileType.FILE));

    act(() => result.current.handleFileClick(file, 2, "associated-native-app"));

    await waitFor(() =>
      expect(feedback).toHaveBeenCalledWith({
        kind: "unavailable",
        message: NATIVE_SMB_UNSUPPORTED_PLATFORM_MESSAGE,
      })
    );
    expect(api.getCompanionUri).not.toHaveBeenCalled();
    expect(result.current.viewInfo).toBeNull();
    expect(result.current.browserViewerPickerState).toBeNull();
  });

  it("offers a viewer or download when a native open click targets a read-only SMB connection", async () => {
    setCompanionDesktopPlatformForTesting("windows");
    const connections = [{ ...requireTestValue(mockConnections[0]), access_mode: "read_only" as const }];
    const storageRegistry = createSmbStorageRegistry(connections);
    const feedback = vi.fn();
    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections,
          contentProviders: createStorageBackedTestContentProviderRegistry(connections),
          storageRegistry,
          isCompanionPaired: true,
          nativeSmbEditCapability: { state: "supported", contractVersion: 1, reason: "Supported" },
          onCompanionNativeOpenFeedback: feedback,
        }),
      { wrapper }
    );
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.sortedFiles).toHaveLength(3));
    const fileIndex = result.current.sortedFiles.findIndex((file) => file.type === FileType.FILE);

    act(() => result.current.handleFileClick(requireTestValue(result.current.sortedFiles[fileIndex]), fileIndex, "associated-native-app"));
    await waitFor(() =>
      expect(feedback).toHaveBeenCalledExactlyOnceWith({
        kind: "unavailable",
        message: "This connection is read-only. Open the file in a Sambee viewer or download a copy.",
      })
    );
    expect(api.getCompanionUri).not.toHaveBeenCalled();
    expect(result.current.viewInfo).toBeNull();
    expect(result.current.browserViewerPickerState).toBeNull();
  });

  it.each([
    {
      source: "SMB",
      connectionId: "conn-1",
      capability: undefined,
      paired: false,
      message: /„Lokale Laufwerke“.*mit Companion zu koppeln/,
    },
    {
      source: "local drive",
      connectionId: "local-drive:c",
      capability: undefined,
      paired: false,
      message: /„Lokale Laufwerke“.*mit Companion zu koppeln/,
    },
    {
      source: "SMB with a known sync error",
      connectionId: "conn-1",
      capability: { state: "unavailable", code: "runtime_unavailable", reason: "Restart Companion and try again." } as const,
      paired: true,
      message: /Starten Sie Companion neu/,
    },
    {
      source: "SMB with an unknown sync error",
      connectionId: "conn-1",
      capability: { state: "unavailable", code: "new_server_error", reason: "Unlocalized server detail." } as const,
      paired: true,
      message: /Öffnen Sie die Hintergrundsynchronisierung/,
    },
  ])("shows localized native open recovery instructions for $source", async ({ connectionId, capability, paired, message }) => {
    await act(() => setLocale("de"));
    try {
      setCompanionDesktopPlatformForTesting("windows");
      const local = connectionId === "local-drive:c";
      const connections = local
        ? [{ ...requireTestValue(mockConnections[0]), id: connectionId, slug: "c", type: "local" }]
        : mockConnections;
      const feedback = vi.fn();
      const { result } = renderHook(
        () =>
          useFileBrowserPane({
            rowHeight: 40,
            connections,
            storageRegistry: createSmbStorageRegistry(connections),
            isCompanionPaired: paired,
            nativeSmbEditCapability: capability,
            onCompanionNativeOpenFeedback: feedback,
          }),
        { wrapper }
      );
      act(() => result.current.applyLocation(connectionId, ""));
      await waitFor(() => expect(result.current.sortedFiles).toHaveLength(3));
      const fileIndex = result.current.sortedFiles.findIndex((file) => file.type === FileType.FILE);

      act(() => result.current.handleFileClick(requireTestValue(result.current.sortedFiles[fileIndex]), fileIndex, "force-native-picker"));
      if (local) {
        await waitFor(() => expect(result.current.notification?.message).toMatch(message));
        expect(feedback).not.toHaveBeenCalled();
      } else {
        await waitFor(() =>
          expect(feedback).toHaveBeenCalledExactlyOnceWith({ kind: "unavailable", message: expect.stringMatching(message) })
        );
      }
      expect(api.getCompanionUri).not.toHaveBeenCalled();
      expect(api.openLocalFile).not.toHaveBeenCalled();
      expect(result.current.viewInfo).toBeNull();
      expect(result.current.browserViewerPickerState).toBeNull();
    } finally {
      await act(() => setLocale("en"));
    }
  });

  it("shows a link-resolution error without opening the source file", async () => {
    const localConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    const link = {
      name: "Missing.lnk",
      path: "Missing.lnk",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    vi.mocked(api.resolveLocalActivation).mockRejectedValue({
      response: { data: { detail: "The link target no longer exists", code: "local_link_target_missing" }, status: 404 },
    });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localConnection],
          storageRegistry: createLocalStorageRegistry() as never,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("local-drive:c", "Links");
    });
    await waitFor(() => {
      expect(result.current.connectionId).toBe("local-drive:c");
    });
    act(() => {
      result.current.handleOpenFileForFile(link, 0);
    });

    await waitFor(() => {
      expect(result.current.error).toBe('File "Missing.lnk" was not found. It may have been moved or deleted.');
    });
    expect(result.current.viewInfo).toBeNull();
    expect(api.openLocalFile).not.toHaveBeenCalled();
  });

  it("ignores a local activation result after navigation supersedes it", async () => {
    const localConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    const link = {
      name: "Report.lnk",
      path: "Report.lnk",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    let resolveActivation!: (value: Awaited<ReturnType<typeof api.resolveLocalActivation>>) => void;
    vi.mocked(api.resolveLocalActivation).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveActivation = resolve;
        })
    );

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localConnection],
          storageRegistry: createLocalStorageRegistry() as never,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("local-drive:c", "Links");
    });
    await waitFor(() => {
      expect(result.current.currentPath).toBe("Links");
    });

    act(() => {
      result.current.handleOpenFileForFile(link, 0);
    });
    await waitFor(() => {
      expect(api.resolveLocalActivation).toHaveBeenCalledWith("local-drive:c", "Links/Report.lnk");
    });

    act(() => {
      result.current.applyLocation("local-drive:c", "Elsewhere");
    });
    await act(async () => {
      resolveActivation({
        drive_id: "c",
        path: "Reports/quarterly.pdf",
        item: {
          name: "quarterly.pdf",
          path: "Reports/quarterly.pdf",
          type: FileType.FILE,
          mime_type: "application/pdf",
          is_readable: true,
          is_hidden: false,
        },
      });
    });

    expect(result.current.currentPath).toBe("Elsewhere");
    expect(result.current.viewInfo).toBeNull();
  });

  it("ignores deferred viewer selection for a superseded local activation", async () => {
    const localConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    const link = {
      name: "Report.lnk",
      path: "Report.lnk",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    const defaultSettings = await api.getCurrentUserSettings();
    vi.mocked(api.getCurrentUserSettings).mockClear();
    let resolveSettings!: (value: Awaited<ReturnType<typeof api.getCurrentUserSettings>>) => void;
    vi.mocked(api.resolveLocalActivation).mockResolvedValue({
      drive_id: "c",
      path: "Reports/quarterly.pdf",
      item: {
        name: "quarterly.pdf",
        path: "Reports/quarterly.pdf",
        type: FileType.FILE,
        mime_type: "application/pdf",
        is_readable: true,
        is_hidden: false,
      },
    });
    vi.mocked(api.getCurrentUserSettings).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSettings = resolve;
        })
    );

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localConnection],
          storageRegistry: createLocalStorageRegistry() as never,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("local-drive:c", "Links");
    });
    await waitFor(() => {
      expect(result.current.currentPath).toBe("Links");
    });

    act(() => {
      result.current.handleOpenFileForFile(link, 0);
    });
    await waitFor(() => {
      expect(api.getCurrentUserSettings).toHaveBeenCalled();
    });

    act(() => {
      result.current.applyLocation("local-drive:c", "Elsewhere");
    });
    await act(async () => {
      resolveSettings(defaultSettings);
    });

    expect(result.current.currentPath).toBe("Elsewhere");
    expect(result.current.viewInfo).toBeNull();
  });

  it("lets a non-local recent file supersede a pending local link activation", async () => {
    const localConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    const remoteConnection = { ...requireTestValue(mockConnections[0]), id: "conn-2", slug: "archive", name: "Archive" };
    const link = {
      name: "Report.lnk",
      path: "Report.lnk",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    };
    const defaultSettings = await api.getCurrentUserSettings();
    vi.mocked(api.getCurrentUserSettings).mockClear();
    let resolveSettings!: (value: Awaited<ReturnType<typeof api.getCurrentUserSettings>>) => void;
    vi.mocked(api.resolveLocalActivation).mockResolvedValue({
      drive_id: "c",
      path: "Reports/quarterly.pdf",
      item: {
        name: "quarterly.pdf",
        path: "Reports/quarterly.pdf",
        type: FileType.FILE,
        mime_type: "application/pdf",
        is_readable: true,
        is_hidden: false,
      },
    });
    vi.mocked(api.validateRecentFileTarget).mockResolvedValue({
      name: "outside.png",
      path: "outside.png",
      type: FileType.FILE,
      mime_type: "image/png",
      size: 100,
      is_readable: true,
      is_hidden: false,
    });
    vi.mocked(api.getCurrentUserSettings).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSettings = resolve;
        })
    );

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localConnection, remoteConnection],
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("local-drive:c", "Links");
      result.current.handleOpenFileForFile(link, 0);
    });
    await waitFor(() => {
      expect(api.getCurrentUserSettings).toHaveBeenCalled();
    });

    await act(async () => {
      await result.current.handleOpenFileAtPath("conn-2", "outside.png", "associated-viewer", "recent-2");
      resolveSettings(defaultSettings);
    });

    await waitFor(() => {
      expect(result.current.viewInfo).toMatchObject({ connectionId: "conn-2", path: "outside.png" });
    });
    expect(api.recordRecentFile).toHaveBeenCalledTimes(1);
    expect(api.recordRecentFile).toHaveBeenCalledWith("conn-2", "outside.png");
  });

  it("does not record a failed directory navigation after a later reload succeeds", async () => {
    const documentsDirectory = mockDirectoryListing.items.find((item) => item.type === "directory" && item.name === "Documents");

    expect(documentsDirectory).toBeDefined();

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("conn-1", "");
    });

    await waitFor(() => {
      expect(result.current.files).toEqual(mockDirectoryListing.items);
    });

    vi.mocked(api.listDirectory).mockRejectedValueOnce(new Error("Directory unavailable"));

    act(() => {
      result.current.handleFileClick(documentsDirectory!);
    });

    await waitFor(() => {
      expect(result.current.error).not.toBeNull();
    });
    expect(result.current.currentPath).toBe("");
    expect(result.current.files).toEqual(mockDirectoryListing.items);

    vi.mocked(api.listDirectory).mockResolvedValueOnce(mockNestedDirectory);

    await act(async () => {
      await result.current.reloadCurrentLocation({ forceRefresh: true });
    });

    expect(api.recordRecentDirectory).not.toHaveBeenCalled();
  });

  it.each(["enter", "up", "breadcrumb"] as const)("sets the destination row on %s during a background refresh", async (direction) => {
    const directory = (name: string, path = name) => ({
      ...requireTestValue(mockDirectoryListing.items[0]),
      name,
      path,
      type: FileType.DIRECTORY,
    });
    const root = { ...mockDirectoryListing, items: [directory("A"), directory("Documents")], total: 2 };
    const child = {
      ...mockNestedDirectory,
      path: "Documents",
      items: [directory("One", "Documents/One"), directory("Two", "Documents/Two")],
      total: 2,
    };
    const entering = direction === "enter";
    const origin = entering ? root : child;
    const destination = entering ? child : root;
    vi.mocked(api.listDirectory).mockResolvedValueOnce(origin);
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", origin.path));
    await waitFor(() => expect(result.current.files).toEqual(origin.items));
    act(() => result.current.seedDirectorySnapshot("conn-1", destination.path, destination.items));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + DIRECTORY_CACHE_TTL_MS);
    try {
      const originRefresh = deferred<typeof root>();
      const destinationRefresh = deferred<typeof root>();
      vi.mocked(api.listDirectory).mockReturnValueOnce(originRefresh.promise).mockReturnValueOnce(destinationRefresh.promise);
      act(() => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: origin.path }));
      const originSignal = vi.mocked(api.listDirectory).mock.lastCall?.[2]?.signal;
      act(() => {
        if (entering) result.current.handleFileClick(requireTestValue(root.items[1]), 1);
        else if (direction === "breadcrumb") result.current.navigateToPath("");
        else result.current.handleNavigateUpDirectory();
      });
      expect(originSignal?.aborted).toBe(true);
      expect(result.current.currentPath).toBe(destination.path);
      const focusedName = () => result.current.sortedFiles[result.current.focusedIndex]?.name;
      expect(focusedName()).toBe(entering ? "One" : "Documents");
      await act(async () => destinationRefresh.resolve(destination));
      expect(focusedName()).toBe(entering ? "One" : "Documents");
    } finally {
      clock.mockRestore();
    }
  });

  it("focuses the created folder when its reload replaces a background refresh", async () => {
    const storageRegistry = createSmbStorageRegistry();
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections, storageRegistry }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));
    const created = { ...requireTestValue(mockDirectoryListing.items[0]), type: FileType.DIRECTORY, name: "ZZZ", path: "ZZZ" };
    const background = deferred<typeof mockDirectoryListing>();
    const afterCreate = deferred<typeof mockDirectoryListing>();
    vi.mocked(api.listDirectory).mockReturnValueOnce(background.promise).mockReturnValueOnce(afterCreate.promise);
    vi.mocked(api.createItem).mockResolvedValueOnce(created);
    act(() => result.current.handleDirectoryChanged({ connectionId: "conn-1", path: "" }));
    act(() => result.current.handleNewDirectoryRequest());
    await act(async () => result.current.handleCreateConfirm(created.name));
    expect(api.createItem).toHaveBeenCalledWith("conn-1", "", created.name, "directory");
    await act(async () => afterCreate.resolve({ ...mockDirectoryListing, items: [...mockDirectoryListing.items, created], total: 4 }));
    expect(result.current.sortedFiles[result.current.focusedIndex]?.name).toBe(created.name);
  });

  it.each([
    ["create", "another directory"],
    ["rename", "another directory"],
    ["rename", "the same directory"],
  ] as const)("refreshes the changed listing after %s completes in a tab at %s", async (mutation, tabLocation) => {
    const storageRegistry = createSmbStorageRegistry();
    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
          storageRegistry,
          isLocationMonitoredElsewhere: () => true,
        }),
      { wrapper }
    );
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));
    const sourceTab = result.current.selectedTabId;
    const original = requireTestValue(result.current.sortedFiles[0]);
    const changed = { ...original, name: "AAA changed", path: "AAA changed" };
    const listing = {
      ...mockDirectoryListing,
      items:
        mutation === "create"
          ? [...mockDirectoryListing.items, changed]
          : mockDirectoryListing.items.map((entry) => (entry === original ? changed : entry)),
    };
    const pendingMutation = deferred<typeof changed>();
    if (mutation === "create") {
      vi.mocked(api.createItem).mockReturnValueOnce(pendingMutation.promise);
      act(() => result.current.handleNewDirectoryRequest());
    } else {
      vi.mocked(api.renameItem).mockReturnValueOnce(pendingMutation.promise);
      act(() => result.current.handleRenameForFile(original, 0));
    }
    let completion: Promise<void> | undefined;
    act(() => {
      completion =
        mutation === "create" ? result.current.handleCreateConfirm(changed.name) : result.current.handleRenameConfirm(changed.name);
    });
    expect(mutation === "create" ? api.createItem : api.renameItem).toHaveBeenCalledOnce();

    act(() => {
      result.current.createTab({ focusList: false });
    });
    const sameDirectory = tabLocation === "the same directory";
    if (!sameDirectory) {
      act(() => result.current.applyLocation("conn-1", "Documents"));
      await waitFor(() => expect(result.current.files).toEqual(mockNestedDirectory.items));
    }
    const currentTab = result.current.selectedTabId;
    const currentRowIndex = result.current.sortedFiles.length - 1;
    const currentRow = requireTestValue(result.current.sortedFiles[currentRowIndex]);
    act(() => result.current.selectItem(currentRow, currentRowIndex));

    vi.mocked(api.listDirectory).mockClear().mockResolvedValueOnce(listing);
    await act(async () => {
      pendingMutation.resolve(changed);
      await completion;
    });
    expect(result.current.selectedTabId).toBe(currentTab);
    expect(result.current.sortedFiles[result.current.focusedIndex]?.path).toBe(currentRow.path);
    expect(result.current.selectedFiles).toEqual(new Set([currentRow.path]));
    if (!sameDirectory) {
      expect(api.listDirectory).not.toHaveBeenCalled();
      act(() => {
        result.current.selectTab(sourceTab, { focusList: false });
      });
    }
    await waitFor(() => expect(result.current.files).toEqual(listing.items));
    expect(api.listDirectory).toHaveBeenCalledExactlyOnceWith("conn-1", "", expect.anything());
  });

  it("does not publish a return listing requested before a create completed", async () => {
    const storageRegistry = createSmbStorageRegistry();
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections, storageRegistry }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));

    const original = requireTestValue(result.current.sortedFiles[0]);
    const created = { ...original, type: FileType.DIRECTORY, name: "Created", path: "Created" };
    const create = deferred<typeof created>();
    vi.mocked(api.createItem).mockReturnValueOnce(create.promise);
    act(() => result.current.handleNewDirectoryRequest());
    act(() => {
      void result.current.handleCreateConfirm(created.name);
    });
    expect(api.createItem).toHaveBeenCalledOnce();
    act(() => {
      result.current.applyLocation("conn-1", "Documents");
      result.current.clearCaches();
    });
    await waitFor(() => expect(result.current.files).toEqual(mockNestedDirectory.items));

    const oldListing = deferred<typeof mockDirectoryListing>();
    const freshListing = deferred<typeof mockDirectoryListing>();
    vi.mocked(api.listDirectory).mockClear().mockReturnValueOnce(oldListing.promise).mockReturnValueOnce(freshListing.promise);
    act(() => result.current.navigateToPath(""));
    expect(api.listDirectory).toHaveBeenCalledOnce();
    await act(async () => create.resolve(created));
    await act(async () => oldListing.resolve(mockDirectoryListing));
    expect(result.current.currentPath).toBe("Documents");
    expect(api.listDirectory).toHaveBeenCalledTimes(2);

    const listing = { ...mockDirectoryListing, items: [...mockDirectoryListing.items, created] };
    await act(async () => freshListing.resolve(listing));
    expect(result.current.currentPath).toBe("");
    expect(result.current.files).toEqual(listing.items);
  });

  it.each(["row choice", "failed reload"] as const)("does not apply create focus after a %s", async (condition) => {
    const storageRegistry = createSmbStorageRegistry();
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections, storageRegistry }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));
    const chosenIndex = condition === "row choice" ? result.current.sortedFiles.length - 1 : result.current.focusedIndex;
    const chosen = requireTestValue(result.current.sortedFiles[chosenIndex]);
    const created = { ...chosen, type: FileType.DIRECTORY, name: "AAA created", path: "AAA created" };
    const listing = { ...mockDirectoryListing, items: [...mockDirectoryListing.items, created] };
    const reload = deferred<typeof listing>();
    vi.mocked(api.createItem).mockResolvedValueOnce(created);
    if (condition === "row choice") {
      vi.mocked(api.listDirectory).mockReturnValueOnce(reload.promise);
    } else {
      vi.mocked(api.listDirectory).mockRejectedValueOnce(new Error("Directory unavailable"));
    }
    act(() => result.current.handleNewDirectoryRequest());
    await act(async () => result.current.handleCreateConfirm(created.name));
    if (condition === "row choice") {
      act(() => result.current.selectItem(chosen, chosenIndex));
      await act(async () => reload.resolve(listing));
    } else {
      await waitFor(() => expect(result.current.error).not.toBeNull());
      vi.mocked(api.listDirectory).mockResolvedValueOnce(listing);
      await act(async () => result.current.reloadCurrentLocation({ forceRefresh: true, preserveVisibleContent: true }));
    }
    expect(result.current.files).toEqual(listing.items);
    expect(result.current.sortedFiles[result.current.focusedIndex]?.path).toBe(chosen.path);
  });

  it.each([
    ["no input", "Documents"],
    ["pointer selection", "A"],
    ["keyboard movement", "Z"],
  ] as const)("resolves parent focus after a stale cache with %s", async (input, expectedName) => {
    const child = requireTestValue(mockDirectoryListing.items.find((item) => item.name === "Documents"));
    const first = { ...child, name: "A", path: "A" };
    const last = { ...child, name: "Z", path: "Z" };
    const cached = [first, last];
    const root = { ...mockDirectoryListing, items: [first, child, last], total: 3 };
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", "Documents"));
    await waitFor(() => expect(result.current.files).toEqual(mockNestedDirectory.items));
    const list = document.createElement("div");
    list.tabIndex = 0;
    document.body.appendChild(list);
    act(() => result.current.listContainerRef(list));
    list.focus();
    act(() => result.current.seedDirectorySnapshot("conn-1", "", cached));
    const refresh = deferred<typeof root>();
    vi.mocked(api.listDirectory).mockReturnValueOnce(refresh.promise);
    vi.useFakeTimers();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + DIRECTORY_CACHE_TTL_MS);
    try {
      act(() => result.current.handleNavigateUpDirectory());
      expect(result.current.files).toEqual(cached);
      expect(result.current.focusedIndex).toBe(0);
      if (input === "pointer selection") {
        act(() => result.current.selectItemFromIcon(first, 0, false, false));
      } else if (input === "keyboard movement") {
        act(() => result.current.handleNavigateDown());
        expect(result.current.focusedIndex).toBe(0);
      }
      await act(async () => refresh.resolve(root));
      expect(result.current.sortedFiles[result.current.focusedIndex]?.name).toBe(expectedName);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
      list.remove();
    }
  });

  it("commits a fresh cached parent immediately without a listing request", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", "Documents"));
    await waitFor(() => expect(result.current.files).toEqual(mockNestedDirectory.items));
    act(() => result.current.seedDirectorySnapshot("conn-1", "", mockDirectoryListing.items));
    vi.mocked(api.listDirectory).mockClear();

    act(() => result.current.handleNavigateUpDirectory());

    expect(result.current.currentPath).toBe("");
    expect(result.current.files).toEqual(mockDirectoryListing.items);
    expect(result.current.navigationPending).toBe(false);
    expect(api.listDirectory).not.toHaveBeenCalled();
  });

  it("commits a stale cached parent immediately and preserves its rows during refresh", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", "Documents"));
    await waitFor(() => expect(result.current.files).toEqual(mockNestedDirectory.items));
    act(() => result.current.seedDirectorySnapshot("conn-1", "", mockDirectoryListing.items));
    const refresh = deferred<typeof mockDirectoryListing>();
    vi.mocked(api.listDirectory).mockReturnValueOnce(refresh.promise);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + DIRECTORY_CACHE_TTL_MS);
    try {
      act(() => result.current.handleNavigateUpDirectory());
      expect(result.current.currentPath).toBe("");
      expect(result.current.files).toEqual(mockDirectoryListing.items);
      expect(result.current.loading).toBe(false);
      expect(result.current.navigationPending).toBe(true);
      await act(async () => refresh.resolve(mockEmptyDirectory));
      expect(result.current.files).toEqual([]);
      expect(result.current.navigationPending).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["abort", "late response"] as const)(
    "keeps a stale cached parent's refresh pending after the previous navigation settles with %s",
    async (completion) => {
      const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
      act(() => result.current.applyLocation("conn-1", "one/two/three"));
      await waitFor(() => expect(result.current.loading).toBe(false));
      act(() => result.current.seedDirectorySnapshot("conn-1", "one", mockDirectoryListing.items));
      const first = deferred<typeof mockDirectoryListing>();
      const refresh = deferred<typeof mockDirectoryListing>();
      vi.mocked(api.listDirectory)
        .mockClear()
        .mockImplementationOnce((_connectionId, _path, options) => {
          if (completion === "late response") return first.promise;
          return new Promise<typeof mockDirectoryListing>((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
        })
        .mockReturnValueOnce(refresh.promise);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + DIRECTORY_CACHE_TTL_MS);
      try {
        act(() => result.current.handleNavigateUpDirectory());
        const firstSignal = vi.mocked(api.listDirectory).mock.calls[0]?.[2]?.signal;
        act(() => result.current.handleNavigateUpDirectory());
        expect(firstSignal?.aborted).toBe(true);
        expect(result.current.currentPath).toBe("one");
        expect(api.listDirectory).toHaveBeenLastCalledWith("conn-1", "one", expect.anything());
        await act(async () => first.resolve(mockEmptyDirectory));
        expect(result.current.navigationPending).toBe(true);
        expect(result.current.files).toEqual(mockDirectoryListing.items);
        await act(async () => refresh.resolve({ ...mockEmptyDirectory, path: "one" }));
        expect(result.current.navigationPending).toBe(false);
        expect(result.current.files).toEqual([]);
      } finally {
        clock.mockRestore();
      }
    }
  );

  it("recovers when a stale cached parent no longer exists", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", "Documents/child"));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.seedDirectorySnapshot("conn-1", "Documents", mockNestedDirectory.items));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + DIRECTORY_CACHE_TTL_MS);
    vi.mocked(api.listDirectory).mockRejectedValueOnce({ response: { status: 404, data: { detail: { code: "directory_not_found" } } } });
    try {
      act(() => result.current.handleNavigateUpDirectory());
      expect(result.current.currentPath).toBe("Documents");
      await waitFor(() => expect(result.current.currentPath).toBe(""));
      expect(result.current.files).toEqual(mockDirectoryListing.items);
      expect(result.current.navigationPending).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("goes up two levels on two fast parent requests and ignores the aborted response", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", "one/two/three"));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const first = deferred<typeof mockDirectoryListing>();
    const second = deferred<typeof mockDirectoryListing>();
    vi.mocked(api.listDirectory).mockClear().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    act(() => result.current.handleNavigateUpDirectory());
    expect(result.current.navigationPending).toBe(true);
    expect(result.current.currentPath).toBe("one/two/three");
    const firstSignal = vi.mocked(api.listDirectory).mock.calls[0]?.[2]?.signal;
    act(() => result.current.handleNavigateUpDirectory());
    expect(firstSignal?.aborted).toBe(true);
    expect(api.listDirectory).toHaveBeenLastCalledWith("conn-1", "one", expect.anything());
    await act(async () => first.resolve(mockEmptyDirectory));
    expect(result.current.navigationPending).toBe(true);
    await act(async () => second.resolve({ ...mockEmptyDirectory, path: "one" }));
    expect(result.current.currentPath).toBe("one");
    expect(result.current.navigationPending).toBe(false);
  });

  it("clears pending navigation when returning to the displayed path", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", "Documents"));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const pending = deferred<typeof mockDirectoryListing>();
    vi.mocked(api.listDirectory).mockReturnValueOnce(pending.promise);
    act(() => result.current.handleNavigateUpDirectory());
    expect(result.current.navigationPending).toBe(true);
    act(() => result.current.navigateToPath("Documents"));
    expect(result.current.navigationPending).toBe(false);
    await act(async () => pending.resolve(mockEmptyDirectory));
    expect(result.current.currentPath).toBe("Documents");
  });

  it.each(["expired", "evicted"] as const)("fetches an %s parent instead of showing an unusable cache entry", async (kind) => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", "Documents"));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.seedDirectorySnapshot("conn-1", "", mockDirectoryListing.items));
    if (kind === "evicted") {
      act(() => {
        for (let number = 0; number < DIRECTORY_CACHE_MAX_ENTRIES; number += 1) {
          result.current.seedDirectorySnapshot("conn-1", `other-${number}`, []);
        }
      });
    }
    const pending = deferred<typeof mockDirectoryListing>();
    vi.mocked(api.listDirectory).mockReturnValueOnce(pending.promise);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + (kind === "expired" ? DIRECTORY_CACHE_STALE_MAX_AGE_MS : 0));
    try {
      act(() => result.current.handleNavigateUpDirectory());
      expect(result.current.currentPath).toBe("Documents");
      expect(result.current.navigationPending).toBe(true);
      await act(async () => pending.resolve(mockDirectoryListing));
      expect(result.current.currentPath).toBe("");
      expect(result.current.navigationPending).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps the original location and selection when a target directory is missing", async () => {
    const onNavigatePath = vi.fn();
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections, onNavigatePath }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));
    act(() => result.current.selectItem(result.current.sortedFiles[1]!, 1));
    const selection = new Set(result.current.selectedFiles);
    vi.mocked(api.listDirectory).mockRejectedValueOnce({
      response: { status: 404, data: { detail: { code: "directory_not_found", message: "The folder was not found." } } },
    });
    act(() => result.current.navigateToPath("missing"));
    expect(result.current.navigationPending).toBe(true);
    await waitFor(() => expect(result.current.error).toBe('Folder "missing" was not found. It may have been moved or deleted.'));
    expect(result.current.navigationPending).toBe(false);
    expect(result.current.notification).toMatchObject({
      message: "Folder not found. It may have been moved or deleted.",
      targetLabel: `${mockConnections[0]!.name}: /missing`,
    });
    expect(result.current.currentPath).toBe("");
    expect(result.current.files).toEqual(mockDirectoryListing.items);
    expect(result.current.selectedFiles).toEqual(selection);
    expect(onNavigatePath).not.toHaveBeenCalled();
    act(() => result.current.setError("A later operation failed."));
    await waitFor(() => expect(result.current.notification?.message).toBe("A later operation failed."));
    expect(result.current.notification?.targetLabel).toBeUndefined();
  });

  it("retries the failed target instead of reloading the displayed directory", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));
    vi.mocked(api.listDirectory).mockRejectedValueOnce({ response: { status: 503, data: { detail: { code: "directory_unavailable" } } } });
    act(() => result.current.navigateToPath("Documents"));
    await waitFor(() => expect(result.current.notification?.onRetry).toBeTypeOf("function"));
    expect(result.current.currentPath).toBe("");
    act(() => result.current.notification?.onRetry?.());
    await waitFor(() => expect(result.current.currentPath).toBe("Documents"));
    expect(result.current.files).toEqual(mockNestedDirectory.items);
  });

  it("keeps full captured paths for failures with the same basename", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));
    for (const path of ["Projects/Reports", "Archive/Reports"]) {
      vi.mocked(api.listDirectory).mockRejectedValueOnce({ response: { status: 404, data: { detail: { code: "directory_not_found" } } } });
      act(() => result.current.navigateToPath(path));
      await waitFor(() => expect(result.current.notification?.targetLabel).toBe(`${mockConnections[0]!.name}: /${path}`));
      expect(result.current.notification?.failureKey).toBe(JSON.stringify(["conn-1", path]));
      expect(result.current.currentPath).toBe("");
    }
  });

  it("identifies the parent that failed during recovery", async () => {
    vi.mocked(api.listDirectory).mockImplementation(async (_connectionId, path) => {
      if (path === "deleted/child") throw { response: { status: 404, data: { detail: { code: "directory_not_found" } } } };
      throw { response: { status: 503, data: { detail: { code: "directory_unavailable" } } } };
    });
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", "deleted/child"));
    await waitFor(() => expect(result.current.notification?.targetLabel).toBe(`${mockConnections[0]!.name}: /deleted`));
    expect(result.current.notification?.message).toBe("Failed to load directory contents. Please try again.");
    expect(result.current.notification?.failureKey).toBe(JSON.stringify(["conn-1", "deleted"]));
  });

  it("validates history for the displayed folder and recovers when it was deleted", async () => {
    vi.mocked(api.searchRecentDirectories).mockResolvedValue({
      result_limit: 10,
      results: [{ id: "recent-current", connection_id: "conn-1", path: "Documents", last_visited_at: "2026-01-01T00:00:00Z" }],
    });
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", "Documents"));
    await waitFor(() => expect(result.current.files).toEqual(mockNestedDirectory.items));
    await act(async () => {
      await result.current.directorySearchProvider.fetchResults("", new AbortController().signal);
    });
    vi.mocked(api.listDirectory).mockRejectedValueOnce({ response: { status: 404, data: { detail: { code: "directory_not_found" } } } });
    act(() => result.current.directorySearchProvider.onSelect("recent-directory:recent-current"));
    await waitFor(() => expect(result.current.currentPath).toBe(""));
    expect(result.current.files).toEqual(mockDirectoryListing.items);
    expect(api.removeRecentDirectory).toHaveBeenCalledWith("recent-current");
    expect(result.current.notification?.message).toContain('Opened "/" instead.');
  });

  it("recovers a missing initial directory to an accessible parent", async () => {
    const onResolveRouteLocation = vi.fn();
    vi.mocked(api.listDirectory).mockImplementation(async (_connectionId, path) => {
      if (path === "deleted/child" || path === "deleted") {
        throw { response: { status: 404, data: { detail: { code: "directory_not_found" } } } };
      }
      return mockDirectoryListing;
    });
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections, onResolveRouteLocation }), {
      wrapper,
    });
    act(() => result.current.applyLocation("conn-1", "deleted/child"));
    await waitFor(() => expect(onResolveRouteLocation).toHaveBeenCalledWith("", null));
    expect(result.current.currentPath).toBe("");
    expect(result.current.files).toEqual(mockDirectoryListing.items);
    expect(result.current.notification?.message).toContain('Opened "/" instead.');
    expect(result.current.notification?.targetLabel).toBe(`${mockConnections[0]!.name}: /deleted/child`);
  });

  it.each(["text", "markdown"] as const)("preserves the %s viewer session during missing-directory recovery", async (viewerId) => {
    const onResolveRouteLocation = vi.fn();
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections, onResolveRouteLocation }), {
      wrapper,
    });
    act(() => result.current.applyLocation("conn-1", "Documents"));
    await waitFor(() => expect(result.current.files).toEqual(mockNestedDirectory.items));
    const viewer = { connectionId: "conn-1", path: "Documents/draft.md", viewerId, mimeType: "text/plain", sessionId: "dirty-session" };
    act(() => result.current.setViewInfo(viewer));
    vi.mocked(api.listDirectory).mockRejectedValueOnce({ response: { status: 404, data: { detail: { code: "directory_not_found" } } } });
    await act(async () => result.current.reloadCurrentLocation({ forceRefresh: true }));
    await waitFor(() => expect(result.current.currentPath).toBe(""));
    expect(result.current.viewInfo).toBe(viewer);
    expect(result.current.files).toEqual(mockDirectoryListing.items);
    expect(onResolveRouteLocation).toHaveBeenCalledWith("", null);
  });

  it.each(["directory_access_denied", "not_a_directory"])("continues recovery past a parent with %s", async (code) => {
    vi.mocked(api.listDirectory).mockImplementation(async (_connectionId, path) => {
      if (path === "deleted/child") throw { response: { status: 404, data: { detail: { code: "directory_not_found" } } } };
      if (path === "deleted") throw { response: { status: 403, data: { detail: { code } } } };
      return mockDirectoryListing;
    });
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", "deleted/child"));
    await waitFor(() => expect(result.current.currentPath).toBe(""));
    expect(result.current.files).toEqual(mockDirectoryListing.items);
  });

  it("keeps local pairing controls and retries the failed local target while displaying SMB", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));
    act(() => result.current.selectItem(result.current.sortedFiles[1]!, 1));
    const selection = new Set(result.current.selectedFiles);
    vi.mocked(api.listDirectory).mockRejectedValueOnce({ response: { status: 401, data: { code: "companion_pairing_missing" } } });
    act(() => result.current.applyLocation("local-drive:c", "Documents"));
    await waitFor(() => expect(result.current.companionPairingError).toBe("pairing_required"));
    expect(result.current.connectionId).toBe("conn-1");
    expect(result.current.selectedFiles).toEqual(selection);
    expect(result.current.monitoredLocation).toEqual({ connectionId: "conn-1", path: "" });
    act(() => result.current.notification?.onRetry?.());
    await waitFor(() => expect(result.current.connectionId).toBe("local-drive:c"));
    expect(result.current.currentPath).toBe("Documents");
    expect(result.current.companionPairingError).toBeNull();
  });

  it("refreshes the displayed SMB folder instead of retrying a failed local target", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));
    vi.mocked(api.listDirectory).mockRejectedValueOnce({ response: { status: 401, data: { code: "companion_pairing_missing" } } });
    act(() => result.current.applyLocation("local-drive:c", "Documents"));
    await waitFor(() => expect(result.current.companionPairingError).toBe("pairing_required"));
    vi.mocked(api.listDirectory).mockClear();
    act(() => result.current.handleRefresh());
    await waitFor(() => expect(api.listDirectory).toHaveBeenCalled());
    expect(vi.mocked(api.listDirectory).mock.calls.every(([connectionId, path]) => connectionId === "conn-1" && path === "")).toBe(true);
    expect(result.current.connectionId).toBe("conn-1");
  });

  it("keeps the original connection and monitor when a cross-connection target fails", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.monitoredLocation).toEqual({ connectionId: "conn-1", path: "" }));
    vi.mocked(api.listDirectory).mockRejectedValueOnce({ response: { status: 404, data: { detail: { code: "directory_not_found" } } } });
    act(() => result.current.applyLocation("conn-2", "missing"));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.connectionId).toBe("conn-1");
    expect(result.current.currentPath).toBe("");
    expect(result.current.files).toEqual(mockDirectoryListing.items);
    expect(result.current.monitoredLocation).toEqual({ connectionId: "conn-1", path: "" });
  });

  it("ignores a late directory response after a newer navigation commits", async () => {
    const slow = deferred<typeof mockDirectoryListing>();
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));
    vi.mocked(api.listDirectory).mockImplementation(async (_connectionId, path) => (path === "slow" ? slow.promise : mockNestedDirectory));
    act(() => result.current.navigateToPath("slow"));
    expect(result.current.currentPath).toBe("");
    act(() => result.current.navigateToPath("fast"));
    await waitFor(() => expect(result.current.currentPath).toBe("fast"));
    await act(async () => slow.resolve(mockDirectoryListing));
    expect(result.current.currentPath).toBe("fast");
    expect(result.current.files).toEqual(mockNestedDirectory.items);
  });

  it.each(["breadcrumb", "route"])(
    "cancels pending navigation when returning to the displayed folder through %s navigation",
    async (kind) => {
      const slow = deferred<typeof mockDirectoryListing>();
      const onNavigatePath = vi.fn();
      const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections, onNavigatePath }), { wrapper });
      act(() => result.current.applyLocation("conn-1", ""));
      await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));
      act(() => result.current.selectItem(requireTestValue(result.current.sortedFiles[1]), 1));
      const selection = new Set(result.current.selectedFiles);
      vi.mocked(api.listDirectory).mockImplementation(async (_connectionId, path) =>
        path === "slow" ? slow.promise : mockDirectoryListing
      );

      act(() => result.current.navigateToPath("slow"));
      const pendingSignal = vi.mocked(api.listDirectory).mock.lastCall?.[2]?.signal;
      expect(pendingSignal?.aborted).toBe(false);
      act(() => {
        if (kind === "breadcrumb") result.current.navigateToPath("");
        else result.current.applyLocation("conn-1", "");
      });
      expect(pendingSignal?.aborted).toBe(true);

      await act(async () => slow.resolve(mockNestedDirectory));
      expect(result.current.currentPath).toBe("");
      expect(result.current.files).toEqual(mockDirectoryListing.items);
      expect(result.current.selectedFiles).toEqual(selection);
      expect(result.current.loading).toBe(false);
      expect(onNavigatePath).not.toHaveBeenCalled();
    }
  );

  it("does not let slow parent recovery replace a newer route", async () => {
    const parentListing = deferred<typeof mockDirectoryListing>();
    vi.mocked(api.listDirectory).mockImplementation(async (_connectionId, path) => {
      if (path === "missing/child") throw { response: { status: 404, data: { detail: { code: "directory_not_found" } } } };
      if (path === "missing") return parentListing.promise;
      return mockNestedDirectory;
    });
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", "missing/child"));
    await waitFor(() => expect(api.listDirectory).toHaveBeenCalledWith("conn-1", "missing", expect.anything()));
    act(() => result.current.applyLocation("conn-1", "Elsewhere"));
    await waitFor(() => expect(result.current.files).toEqual(mockNestedDirectory.items));
    await act(async () => parentListing.resolve(mockDirectoryListing));
    expect(result.current.currentPath).toBe("Elsewhere");
    expect(result.current.files).toEqual(mockNestedDirectory.items);
  });

  it.each([
    ["directory_not_found", 404, true],
    ["directory_access_denied", 403, false],
    ["connection_not_found", 404, false],
    ["directory_unavailable", 503, false],
  ])("removes directory history only for confirmed absence: %s", async (code, status, shouldRemove) => {
    vi.mocked(api.searchRecentDirectories).mockResolvedValue({
      result_limit: 10,
      results: [{ id: "recent-missing", connection_id: "conn-1", path: "missing", last_visited_at: "2026-01-01T00:00:00Z" }],
    });
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));
    await act(async () => {
      await result.current.directorySearchProvider.fetchResults("", new AbortController().signal);
    });
    vi.mocked(api.listDirectory).mockRejectedValueOnce({ response: { status, data: { detail: { code } } } });
    act(() => result.current.directorySearchProvider.onSelect("recent-directory:recent-missing"));
    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(api.removeRecentDirectory).toHaveBeenCalledTimes(shouldRemove ? 1 : 0);
    expect(result.current.currentPath).toBe("");
  });

  it.each([
    ["directory_not_found", 404, true],
    ["directory_access_denied", 403, false],
    ["not_a_directory", 409, false],
    [undefined, 404, false],
    ["directory_unavailable", 500, false],
  ])(
    "handles Companion directory history errors without confusing unavailable drives with missing folders: %s",
    async (code, status, shouldRemove) => {
      const connectionId = "local-drive:d";
      vi.mocked(api.searchRecentDirectories).mockResolvedValue({
        result_limit: 10,
        results: [{ id: "recent-local", connection_id: connectionId, path: "missing", last_visited_at: "2026-01-01T00:00:00Z" }],
      });
      const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
      act(() => result.current.applyLocation(connectionId, ""));
      await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));
      act(() => result.current.selectItem(result.current.sortedFiles[1]!, 1));
      const selection = new Set(result.current.selectedFiles);
      await act(async () => {
        await result.current.directorySearchProvider.fetchResults("", new AbortController().signal);
      });
      vi.mocked(api.listDirectory).mockRejectedValueOnce({ response: { status, data: { detail: "Safe Companion message", code } } });
      act(() => result.current.directorySearchProvider.onSelect("recent-directory:recent-local"));
      await waitFor(() => expect(result.current.error).not.toBeNull());
      expect(api.listDirectory).toHaveBeenLastCalledWith(connectionId, "missing", expect.anything());
      expect(api.removeRecentDirectory).toHaveBeenCalledTimes(shouldRemove ? 1 : 0);
      if (shouldRemove) expect(api.removeRecentDirectory).toHaveBeenCalledWith("recent-local");
      expect(result.current.connectionId).toBe(connectionId);
      expect(result.current.currentPath).toBe("");
      expect(result.current.files).toEqual(mockDirectoryListing.items);
      expect(result.current.selectedFiles).toEqual(selection);
      expect(result.current.monitoredLocation).toEqual({ connectionId, path: "" });
    }
  );

  it("recovers a missing local deep link through deleted ancestors to the drive root", async () => {
    const connectionId = "local-drive:d";
    const onResolveRouteLocation = vi.fn();
    vi.mocked(api.listDirectory).mockImplementation(async (_connectionId, path) => {
      if (path) throw { response: { status: 404, data: { detail: "The folder was not found.", code: "directory_not_found" } } };
      return mockDirectoryListing;
    });
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections, onResolveRouteLocation }), {
      wrapper,
    });
    act(() => result.current.applyLocation(connectionId, "deleted/child"));
    await waitFor(() => expect(onResolveRouteLocation).toHaveBeenCalledWith("", null));
    expect(result.current.currentPath).toBe("");
    expect(result.current.files).toEqual(mockDirectoryListing.items);
    expect(result.current.monitoredLocation).toEqual({ connectionId, path: "" });
    expect(result.current.notification?.message).toContain('Opened "/" instead.');
    expect(api.listDirectory).toHaveBeenCalledWith(connectionId, "deleted", expect.anything());
  });

  it("retries a failed local target instead of reloading the displayed folder", async () => {
    const connectionId = "local-drive:d";
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation(connectionId, ""));
    await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));
    vi.mocked(api.listDirectory).mockRejectedValueOnce({
      response: { status: 500, data: { detail: "The folder could not be opened.", code: "directory_unavailable" } },
    });
    act(() => result.current.navigateToPath("Documents"));
    await waitFor(() => expect(result.current.notification?.onRetry).toBeTypeOf("function"));
    expect(result.current.currentPath).toBe("");
    act(() => result.current.notification?.onRetry?.());
    await waitFor(() => expect(result.current.currentPath).toBe("Documents"));
    expect(result.current.files).toEqual(mockNestedDirectory.items);
    expect(result.current.monitoredLocation).toEqual({ connectionId, path: "Documents" });
  });

  it("clears stale rows if a deleted current directory has no accessible parent", async () => {
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", "Documents"));
    await waitFor(() => expect(result.current.files).toHaveLength(3));
    vi.mocked(api.listDirectory).mockRejectedValue({ response: { status: 404, data: { detail: { code: "directory_not_found" } } } });
    await act(async () => result.current.reloadCurrentLocation({ forceRefresh: true }));
    expect(result.current.files).toEqual([]);
    expect(result.current.selectedFiles.size).toBe(0);
    expect(result.current.loading).toBe(false);
  });

  it("resets the file list scroll position when navigating into a fresh child directory", async () => {
    const documentsDirectory = mockDirectoryListing.items.find((item) => item.type === "directory" && item.name === "Documents");

    expect(documentsDirectory).toBeDefined();

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    const scrollContainer = document.createElement("div");
    Object.defineProperty(scrollContainer, "scrollTop", {
      value: 120,
      writable: true,
      configurable: true,
    });

    act(() => {
      (result.current.parentRef as { current: HTMLDivElement | null }).current = scrollContainer as HTMLDivElement;
      result.current.applyLocation("conn-1", "");
    });

    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
      expect(result.current.files.length).toBeGreaterThan(0);
    });

    act(() => {
      scrollContainer.scrollTop = 120;
      result.current.handleFileClick(documentsDirectory!);
    });

    await waitFor(() => {
      expect(result.current.currentPath).toBe("Documents");
      expect(scrollContainer.scrollTop).toBe(0);
    });
  });

  it("falls back to the first item when saved directory history targets a missing file", async () => {
    const scrollContainer = document.createElement("div");
    Object.defineProperty(scrollContainer, "scrollTop", {
      value: 120,
      writable: true,
      configurable: true,
    });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    act(() => {
      (result.current.parentRef as { current: HTMLDivElement | null }).current = scrollContainer as HTMLDivElement;
      result.current.restoreRecoverySnapshot({
        connectionId: "conn-1",
        path: "Documents",
        items: mockNestedDirectory.items,
        sortBy: "name",
        sortDirection: "asc",
        focusedIndex: 0,
        focusedFileName: "Missing Folder",
        selectedFileNames: [],
        viewInfo: null,
        scrollOffset: 120,
      });
    });

    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
      expect(result.current.currentPath).toBe("Documents");
      expect(result.current.focusedIndex).toBe(0);
      expect(scrollContainer.scrollTop).toBe(0);
    });
  });

  it("opens a child directory fresh instead of restoring stale per-directory history from a previous visit", async () => {
    const documentsDirectory = requireTestValue(mockDirectoryListing.items.find((item) => item.name === "Documents"));
    const workDirectory = requireTestValue(mockNestedDirectory.items.find((item) => item.name === "Work"));
    const { result, unmount } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections }), { wrapper });
    act(() => result.current.applyLocation("conn-1", ""));
    await waitFor(() => expect(result.current.files).toEqual(mockDirectoryListing.items));

    const { list } = createScrollList(40, 40, 120);
    vi.useFakeTimers();
    try {
      act(() => {
        result.current.parentRef.current = list;
        result.current.listContainerRef(list);
      });
      await act(async () => result.current.handleFileClick(documentsDirectory));
      expect(result.current.currentPath).toBe("Documents");
      act(() => result.current.applyLocation("conn-1", "Documents"));
      act(() => vi.advanceTimersToNextFrame());

      // Entering Work saves a non-default viewport for Documents.
      list.scrollTop = 40;
      await act(async () => result.current.handleFileClick(workDirectory));
      expect(result.current.currentPath).toBe("Documents/Work");
      act(() => result.current.applyLocation("conn-1", "Documents/Work"));
      await act(async () => result.current.applyLocation("conn-1", "Documents"));
      expect(result.current.currentPath).toBe("Documents");
      act(() => vi.advanceTimersToNextFrame());
      expect(result.current.focusedIndex).toBe(1);
      expect(list.scrollTop).toBe(40);

      await act(async () => result.current.handleFileClick(workDirectory));
      expect(result.current.currentPath).toBe("Documents/Work");
      act(() => result.current.applyLocation("conn-1", "Documents/Work"));
      await act(async () => result.current.applyLocation("conn-1", ""));
      expect(result.current.currentPath).toBe("");
      act(() => vi.advanceTimersToNextFrame());

      list.scrollTop = 40;
      await act(async () => result.current.handleFileClick(documentsDirectory));
      expect(result.current.currentPath).toBe("Documents");
      act(() => vi.advanceTimersToNextFrame());
      expect(result.current.focusedIndex).toBe(0);
      expect(list.scrollTop).toBe(0);
    } finally {
      unmount();
      list.remove();
      await act(() => vi.runOnlyPendingTimersAsync());
      vi.useRealTimers();
    }
  });

  it("falls back to the first parent item when navigating up and the previous child row no longer exists", async () => {
    const scrollContainer = document.createElement("div");
    Object.defineProperty(scrollContainer, "scrollTop", {
      value: 77,
      writable: true,
      configurable: true,
    });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    act(() => {
      (result.current.parentRef as { current: HTMLDivElement | null }).current = scrollContainer as HTMLDivElement;
      result.current.restoreRecoverySnapshot({
        connectionId: "conn-1",
        path: "Documents/Ghost",
        items: mockEmptyDirectory.items,
        sortBy: "name",
        sortDirection: "asc",
        focusedIndex: 0,
        focusedFileName: null,
        selectedFileNames: [],
        viewInfo: null,
        scrollOffset: 77,
      });
    });

    await waitFor(() => {
      expect(result.current.currentPath).toBe("Documents/Ghost");
      expect(result.current.focusedIndex).toBe(0);
    });

    act(() => {
      scrollContainer.scrollTop = 77;
      result.current.handleNavigateUpDirectory();
    });

    await waitFor(() => {
      expect(result.current.currentPath).toBe("Documents");
      expect(result.current.focusedIndex).toBe(0);
      expect(scrollContainer.scrollTop).toBe(0);
    });
  });

  it.each(["local_link_target_missing", "item_not_found"])("removes a local recent record for confirmed %s", async (code) => {
    const localConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    vi.mocked(api.resolveLocalActivation).mockRejectedValue({
      response: { data: { code }, status: 404 },
    });
    vi.mocked(api.removeRecentFile).mockResolvedValue(undefined);

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localConnection],
          storageRegistry: createLocalStorageRegistry() as never,
        }),
      { wrapper }
    );

    await act(async () => {
      await result.current.handleOpenFileAtPath("local-drive:c", "Documents/deleted.txt", "associated-viewer", "recent-1");
    });

    expect(api.removeRecentFile).toHaveBeenCalledWith("recent-1");
    expect(result.current.error).toBe('File "deleted.txt" was not found. It may have been moved or deleted.');
    expect(result.current.notification).toMatchObject({
      message: "File not found. It may have been moved or deleted.",
      targetLabel: `${localConnection.name}: /Documents/deleted.txt`,
    });
  });

  it("removes a local recent non-file without navigating to its replacement directory", async () => {
    const localConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    vi.mocked(api.resolveLocalActivation).mockResolvedValue({
      drive_id: "c",
      path: "Documents/report.txt",
      item: { name: "report.txt", path: "Documents/report.txt", type: FileType.DIRECTORY, is_readable: true, is_hidden: false },
    });
    vi.mocked(api.removeRecentFile).mockResolvedValue(undefined);
    const { result } = renderHook(
      () => useFileBrowserPane({ rowHeight: 40, connections: [localConnection], storageRegistry: createLocalStorageRegistry() as never }),
      { wrapper }
    );
    await act(async () => {
      await result.current.handleOpenFileAtPath("local-drive:c", "Documents/report.txt", "associated-viewer", "recent-1");
    });
    expect(api.removeRecentFile).toHaveBeenCalledExactlyOnceWith("recent-1");
    expect(result.current.currentPath).toBe("");
    expect(result.current.error).toBe("This target is not a regular file. Select another file.");
    expect(api.openLocalFile).not.toHaveBeenCalled();
  });

  it("preserves a local recent record when Companion is unavailable", async () => {
    const localConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    vi.mocked(api.resolveLocalActivation).mockRejectedValue({
      response: { data: { detail: "Unknown drive" }, status: 404 },
    });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localConnection],
        }),
      { wrapper }
    );

    await act(async () => {
      await result.current.handleOpenFileAtPath("local-drive:c", "Documents/report.txt", "associated-viewer", "recent-1");
    });

    expect(api.removeRecentFile).not.toHaveBeenCalled();
    expect(result.current.error).toBe("The file could not be opened. Check the connection and retry.");
  });

  it.each([
    ["recent_file_native_launch_failed", "The file could not be opened. Check the connection and retry.", false],
    ["recent_file_target_not_file", "This target is not a regular file. Select another file.", true],
  ] as const)("applies history eligibility for a classified %s native-open failure", async (code, detail, shouldRemove) => {
    const localConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    vi.mocked(api.resolveLocalActivation).mockResolvedValue({
      drive_id: "c",
      path: "Documents/report.txt",
      item: {
        name: "report.txt",
        path: "Documents/report.txt",
        type: FileType.FILE,
        mime_type: "text/plain",
        size: 100,
        is_readable: true,
        is_hidden: false,
      },
    });
    vi.mocked(api.openLocalFile).mockRejectedValue({ response: { data: { code, detail }, status: 500 } });
    vi.mocked(api.removeRecentFile).mockResolvedValue(undefined);

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localConnection],
          storageRegistry: createLocalStorageRegistry() as never,
          isCompanionPaired: true,
        }),
      { wrapper }
    );

    await act(async () => {
      await result.current.handleOpenFileAtPath("local-drive:c", "Documents/report.txt", "associated-native-app", "recent-1");
    });

    await waitFor(() => {
      expect(api.openLocalFile).toHaveBeenCalledWith("local-drive:c", "Documents/report.txt", { forcePicker: false });
      expect(api.removeRecentFile).toHaveBeenCalledTimes(shouldRemove ? 1 : 0);
      if (shouldRemove) expect(api.removeRecentFile).toHaveBeenCalledWith("recent-1");
      expect(result.current.error).toBe(detail);
    });
    if (!shouldRemove) {
      vi.mocked(api.openLocalFile).mockResolvedValue(undefined);
      await act(async () => result.current.notification?.onRetry?.());
      await waitFor(() => expect(api.openLocalFile).toHaveBeenCalledTimes(2));
      expect(result.current.error).toBeNull();
      await act(async () => result.current.handleRefresh());
      expect(api.openLocalFile).toHaveBeenCalledTimes(2);
    }
  });

  it("opens a local recent shortcut at its resolved file target", async () => {
    const sourceConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    vi.mocked(api.resolveLocalActivation).mockResolvedValue({
      drive_id: "d",
      path: "Reports/quarterly.pdf",
      item: {
        name: "quarterly.pdf",
        path: "Reports/quarterly.pdf",
        type: FileType.FILE,
        mime_type: "application/pdf",
        is_readable: true,
        is_hidden: false,
      },
    });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [sourceConnection],
          storageRegistry: createLocalStorageRegistry() as never,
        }),
      { wrapper }
    );

    await act(async () => {
      await result.current.handleOpenFileAtPath("local-drive:c", "Links/Report.lnk", "associated-viewer", "recent-1");
    });

    expect(api.resolveLocalActivation).toHaveBeenCalledWith("local-drive:c", "Links/Report.lnk");
    expect(result.current.viewInfo).toMatchObject({
      connectionId: "local-drive:d",
      path: "Reports/quarterly.pdf",
      mimeType: "application/pdf",
    });
  });

  it("navigates to a directory resolved from a local recent shortcut", async () => {
    const sourceConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    const onNavigateDirectory = vi.fn();
    vi.mocked(api.resolveLocalActivation).mockResolvedValue({
      drive_id: "d",
      path: "Projects/Archive",
      item: {
        name: "Archive",
        path: "Projects/Archive",
        type: FileType.DIRECTORY,
        is_readable: true,
        is_hidden: false,
      },
    });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [sourceConnection],
          onNavigateDirectory,
          storageRegistry: createLocalStorageRegistry() as never,
        }),
      { wrapper }
    );

    await act(async () => {
      await result.current.handleOpenFileAtPath("local-drive:c", "Links/Archive.lnk", "associated-viewer", "recent-1");
    });

    expect(onNavigateDirectory).toHaveBeenCalledWith("local-drive:d", "Projects/Archive");
  });

  it("ignores a recent local activation result after navigation supersedes it", async () => {
    const localConnection = { ...requireTestValue(mockConnections[0]), id: "local-drive:c", slug: "c", type: "local" };
    let resolveActivation!: (value: Awaited<ReturnType<typeof api.resolveLocalActivation>>) => void;
    vi.mocked(api.resolveLocalActivation).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveActivation = resolve;
        })
    );

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: [localConnection],
          storageRegistry: createLocalStorageRegistry() as never,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("local-drive:c", "Links");
    });
    await waitFor(() => {
      expect(result.current.currentPath).toBe("Links");
    });

    let activation: Promise<void>;
    act(() => {
      activation = result.current.handleOpenFileAtPath("local-drive:c", "Links/Archive.lnk", "associated-viewer", "recent-1");
    });
    await waitFor(() => {
      expect(api.resolveLocalActivation).toHaveBeenCalledWith("local-drive:c", "Links/Archive.lnk");
    });

    act(() => {
      result.current.applyLocation("local-drive:c", "Elsewhere");
    });
    await act(async () => {
      resolveActivation({
        drive_id: "c",
        path: "Projects/Archive",
        item: {
          name: "Archive",
          path: "Projects/Archive",
          type: FileType.DIRECTORY,
          is_readable: true,
          is_hidden: false,
        },
      });
      await activation;
    });

    expect(result.current.currentPath).toBe("Elsewhere");
  });

  it("opens an image recent outside the active pane without reusing its gallery", async () => {
    const viewerConnections = [
      requireTestValue(mockConnections[0]),
      { ...requireTestValue(mockConnections[0]), id: "conn-2", name: "Archive", slug: "archive" },
    ];
    vi.mocked(api.validateRecentFileTarget).mockResolvedValue({
      name: "outside.png",
      path: "outside.png",
      type: FileType.FILE,
      mime_type: "image/png",
      size: 100,
      is_readable: true,
      is_hidden: false,
    });

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: viewerConnections,
        }),
      { wrapper }
    );

    act(() => {
      result.current.applyLocation("conn-1", "");
    });

    await waitFor(() => {
      expect(result.current.connectionId).toBe("conn-1");
    });

    await act(async () => {
      await result.current.handleOpenFileAtPath("conn-2", "outside.png", "associated-viewer", "recent-2");
    });

    expect(result.current.viewInfo).toMatchObject({ path: "outside.png", connectionId: "conn-2" });
    expect(result.current.viewInfo?.images).toBeUndefined();
  });

  it.each([true, false])("records each newly displayed gallery image once with presentation updates %s", async (updatePresentation) => {
    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
        }),
      { wrapper }
    );

    act(() => {
      result.current.setViewInfo({
        connectionId: "conn-1",
        path: "first.jpg",
        mimeType: "image/jpeg",
        viewerId: "image",
        images: ["first.jpg", "second.jpg"],
        currentIndex: 0,
        sessionId: "gallery-session",
      });
    });
    act(() => {
      result.current.handleViewIndexChange(0, { updatePresentation });
      result.current.handleViewIndexChange(1, { updatePresentation });
      result.current.handleViewIndexChange(1, { updatePresentation });
    });

    await waitFor(() => {
      expect(api.recordRecentFile).toHaveBeenCalledTimes(2);
      expect(api.recordRecentFile).toHaveBeenNthCalledWith(1, "conn-1", "first.jpg");
      expect(api.recordRecentFile).toHaveBeenNthCalledWith(2, "conn-1", "second.jpg");
    });
    expect(result.current.viewInfo?.path).toBe(updatePresentation ? "second.jpg" : "first.jpg");
  });

  it("aborts a pending cross-connection navigation on eviction and gates navigation on catalog state", async () => {
    const conn2Deferred = deferred<typeof mockDirectoryListing>();
    let conn2CatalogStatus: "ready" | "pending" | "failed" = "ready";
    const onRetry = vi.fn();

    vi.mocked(api.listDirectory).mockImplementation((connId) =>
      connId === "conn-2" ? conn2Deferred.promise : Promise.resolve(mockDirectoryListing)
    );

    const { result } = renderHook(
      () =>
        useFileBrowserPane({
          rowHeight: 40,
          connections: mockConnections,
          getCatalogState: (connectionId) => {
            if (connectionId !== "conn-2" || conn2CatalogStatus === "ready") return { status: "ready" };
            return conn2CatalogStatus === "pending" ? { status: "pending" } : { status: "failed", error: "Catalog failed", onRetry };
          },
        }),
      { wrapper }
    );

    await act(async () => {
      result.current.applyLocation("conn-1", "");
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.files).toHaveLength(mockDirectoryListing.items.length));

    // Start cross-connection navigation from conn-1 to conn-2 while conn-2 listing is pending
    await act(async () => {
      result.current.applyLocation("conn-2", "Remote");
      await Promise.resolve();
    });
    expect(api.listDirectory).toHaveBeenCalledWith("conn-2", "Remote", expect.anything());

    // Evict conn-2 while pane still displays conn-1 — must abort the pending cross-connection navigation
    conn2CatalogStatus = "pending";
    await act(async () => {
      result.current.evictConnectionListings({ kind: "smb", connectionId: "conn-2" });
      await Promise.resolve();
    });

    // Late response from the aborted navigation must NOT commit or populate conn-2
    await act(async () => {
      conn2Deferred.resolve(mockNestedDirectory);
      await Promise.resolve();
    });
    expect(result.current.connectionId).toBe("conn-1");
    expect(result.current.files).toEqual(mockDirectoryListing.items);

    // Navigating to conn-2 while its catalog is failed must not start a listing request and shows catalog retry
    const conn2CallsBefore = vi.mocked(api.listDirectory).mock.calls.filter(([id]) => id === "conn-2").length;
    conn2CatalogStatus = "failed";
    await act(async () => {
      result.current.applyLocation("conn-2", "Remote");
      await Promise.resolve();
    });
    expect(vi.mocked(api.listDirectory).mock.calls.filter(([id]) => id === "conn-2")).toHaveLength(conn2CallsBefore);
    expect(result.current.connectionId).toBe("conn-2");
    expect(result.current.error).toBe("Catalog failed");
    act(() => result.current.handleRetry?.());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("invalidates a pending cross-connection ZIP route resolution on eviction and cancels superseded ZIP navigation on return", async () => {
    const zipBInfo = deferred<Awaited<ReturnType<typeof api.getFileInfo>>>();
    const conn2ZipInfo = deferred<Awaited<ReturnType<typeof api.getFileInfo>>>();
    const zipAListing = {
      archive: { path: "a.zip", size: 100 },
      path: "",
      items: [{ name: "inside-a.txt", path: "inside-a.txt", type: FileType.FILE, state: "readable" as const, is_hidden: false }],
      page_size: 100,
    };
    const zipBListing = {
      archive: { path: "b.zip", size: 100 },
      path: "",
      items: [{ name: "inside-b.txt", path: "inside-b.txt", type: FileType.FILE, state: "readable" as const, is_hidden: false }],
      page_size: 100,
    };

    vi.mocked(api.getFileInfo).mockImplementation((connId, path) => {
      if (connId === "conn-2") return conn2ZipInfo.promise;
      if (path === "b.zip") return zipBInfo.promise;
      return Promise.resolve({ name: "a.zip", path: "a.zip", type: FileType.FILE, size: 100, is_readable: true, is_hidden: false });
    });
    vi.mocked(api.listArchiveDirectory).mockImplementation(async (_connId, archivePath) =>
      archivePath === "b.zip" ? zipBListing : zipAListing
    );

    const storageRegistry = createSmbStorageRegistry();
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections, storageRegistry }), { wrapper });

    // Open ZIP A on conn-1
    await act(async () => {
      result.current.applyLocation("conn-1", "a.zip");
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.archiveLocation?.archivePath).toBe("a.zip"));
    await waitFor(() => expect(result.current.files.map((f) => f.name)).toEqual(["inside-a.txt"]));

    // Start navigating to ZIP B on conn-1, then return to ZIP A before B resolves
    await act(async () => {
      result.current.applyLocation("conn-1", "b.zip");
      await Promise.resolve();
    });
    await waitFor(() => expect(api.getFileInfo).toHaveBeenCalledWith("conn-1", "b.zip", undefined));
    await act(async () => {
      result.current.applyLocation("conn-1", "a.zip");
      await Promise.resolve();
    });

    await act(async () => {
      zipBInfo.resolve({ name: "b.zip", path: "b.zip", type: FileType.FILE, size: 100, is_readable: true, is_hidden: false });
      await Promise.resolve();
    });
    expect(result.current.archiveLocation?.archivePath).toBe("a.zip");
    expect(result.current.files.map((f) => f.name)).toEqual(["inside-a.txt"]);

    // Start cross-connection ZIP resolution on conn-2 while still showing conn-1, then evict conn-2
    await act(async () => {
      result.current.applyLocation("conn-2", "other.zip");
      await Promise.resolve();
    });
    await waitFor(() => expect(api.getFileInfo).toHaveBeenCalledWith("conn-2", "other.zip", undefined));
    await act(async () => {
      result.current.evictConnectionListings({ kind: "smb", connectionId: "conn-2" });
      await Promise.resolve();
    });

    await act(async () => {
      conn2ZipInfo.resolve({ name: "other.zip", path: "other.zip", type: FileType.FILE, size: 100, is_readable: true, is_hidden: false });
      await Promise.resolve();
    });
    expect(result.current.connectionId).toBe("conn-1");
    expect(result.current.archiveLocation?.archivePath).toBe("a.zip");
  });

  it("keeps loaded ZIP page 1 rows visible when appending page 2 fails and retries page 2", async () => {
    const page1 = {
      archive: { path: "paged.zip", size: 200 },
      path: "",
      items: [{ name: "page1.txt", path: "page1.txt", type: FileType.FILE, state: "readable" as const, is_hidden: false }],
      next_cursor: "cursor-2",
      page_size: 1,
    };
    const page2 = {
      archive: { path: "paged.zip", size: 200 },
      path: "",
      items: [{ name: "page2.txt", path: "page2.txt", type: FileType.FILE, state: "readable" as const, is_hidden: false }],
      next_cursor: null,
      page_size: 1,
    };

    vi.mocked(api.getFileInfo).mockResolvedValue({
      name: "paged.zip",
      path: "paged.zip",
      type: FileType.FILE,
      size: 200,
      is_readable: true,
      is_hidden: false,
    });
    let page2Attempts = 0;
    vi.mocked(api.listArchiveDirectory).mockImplementation(async (_connId, _archivePath, _virtualPath, options) => {
      if (!options?.cursor) return page1;
      page2Attempts += 1;
      if (page2Attempts === 1) throw new Error("page 2 failed");
      return page2;
    });

    const storageRegistry = createSmbStorageRegistry();
    const { result } = renderHook(() => useFileBrowserPane({ rowHeight: 40, connections: mockConnections, storageRegistry }), { wrapper });
    await act(async () => {
      result.current.applyLocation("conn-1", "paged.zip");
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.files.map((f) => f.name)).toEqual(["page1.txt"]));
    expect(result.current.archiveHasMore).toBe(true);

    // Append page 2 fails — page 1 rows must stay visible and listingFailed stays false
    await act(async () => {
      await result.current.loadMoreArchive();
    });
    expect(result.current.files.map((f) => f.name)).toEqual(["page1.txt"]);
    expect(result.current.listingFailed).toBe(false);
    expect(result.current.error).not.toBeNull();
    expect(result.current.notification?.onRetry).toBeDefined();

    // Retrying appends page 2 using the cursor rather than restarting from page 1
    await act(async () => {
      result.current.notification?.onRetry?.();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.files.map((f) => f.name)).toEqual(["page1.txt", "page2.txt"]));
    expect(page2Attempts).toBe(2);
    expect(result.current.error).toBeNull();
  });
});
