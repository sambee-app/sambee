import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import type { MockedObject } from "vitest";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useCachedImageGallery } from "../../hooks/useCachedImageGallery";
import apiService from "../../services/api";
import { authSession } from "../../services/authSession";
import { createMockConnection } from "../../test/fixtures/connections";
import { createMockAuthToken } from "../../test/fixtures/users";
import { requireTestValue } from "../../test/helpers/assertions";
import { renderWithStyles as render } from "../../test/utils/renderWithStyles";
import { SambeeThemeProvider } from "../../theme/ThemeContext";
import { FileType } from "../../types";
import type { ViewerComponentProps } from "../../utils/FileTypeRegistry";
import FileBrowser from "../FileBrowser";

const FILE_LIST_READY_TIMEOUT_MS = 5000;

const { loadImageBlob, recordFilename, recordPending, recordPaneRender } = vi.hoisted(() => ({
  loadImageBlob: vi.fn(),
  recordFilename: vi.fn(),
  recordPending: vi.fn(),
  recordPaneRender: vi.fn(),
}));

// Mock the API service
vi.mock("../../services/api");
const mockedApi = apiService as MockedObject<typeof apiService>;

// Mock @tanstack/react-virtual for virtualized list rendering
vi.mock("@tanstack/react-virtual", () => import("../../__mocks__/@tanstack/react-virtual"));

vi.mock("../FileBrowser/FileBrowserPane", async () => {
  const actual = await vi.importActual<typeof import("../FileBrowser/FileBrowserPane")>("../FileBrowser/FileBrowserPane");
  return {
    ...actual,
    FileBrowserPane: (props: Parameters<typeof actual.FileBrowserPane>[0]) => {
      recordPaneRender();
      return <actual.FileBrowserPane {...props} />;
    },
  };
});

// Mock the view components
vi.mock("../../utils/FileTypeRegistry", async () => {
  const actual = await vi.importActual<typeof import("../../utils/FileTypeRegistry")>("../../utils/FileTypeRegistry");
  function ImageView({
    path,
    images = [path],
    currentIndex: initialIndex = 0,
    onCurrentIndexChange,
    onClose,
    onDeleteRequest,
    connectionId,
    navigation,
    isTransitioning,
  }: ViewerComponentProps) {
    const { currentIndex, setCurrentIndex, filename, errorStates, retryCurrentImage, getCachedImageSrc } = useCachedImageGallery({
      connectionId,
      images,
      initialIndex,
      selectionKey: navigation?.selectionKey,
      onIndexChange: onCurrentIndexChange,
      loadImageBlob,
    });
    useEffect(() => recordFilename(filename), [filename]);
    useEffect(() => recordPending(isTransitioning), [isTransitioning]);
    const error = errorStates.get(currentIndex);
    return (
      <div
        data-testid="image-view"
        data-path={path}
        data-filename={filename}
        data-cached-images={images.map((_, index) => (getCachedImageSrc(index) ? "1" : "0")).join("")}
      >
        Image View
        {error ? (
          <div role="alert">
            {error}
            <button type="button" onClick={retryCurrentImage}>
              Retry
            </button>
          </div>
        ) : null}
        <button type="button" onClick={() => setCurrentIndex((index) => index + 1)}>
          Next image
        </button>
        <button type="button" onClick={() => setCurrentIndex((index) => index - 1)}>
          Previous image
        </button>
        <button type="button" onClick={onClose}>
          Close image
        </button>
        {onDeleteRequest && (
          <button type="button" onClick={onDeleteRequest}>
            Delete viewed image
          </button>
        )}
      </div>
    );
  }

  function MarkdownView() {
    return <div data-testid="markdown-view">Markdown View</div>;
  }

  return {
    ...actual,
    getViewerComponentLoadResult: vi.fn((mimeType: string) => {
      if (mimeType?.startsWith("image/")) {
        return Promise.resolve({
          status: "loaded",
          component: ImageView,
        });
      }
      if (mimeType === "text/markdown") {
        return Promise.resolve({
          status: "loaded",
          component: MarkdownView,
        });
      }
      return Promise.resolve({ status: "unsupported" });
    }),
    getViewerComponent: vi.fn((mimeType: string) => {
      if (mimeType?.startsWith("image/")) {
        return Promise.resolve(function ImageView() {
          return <div data-testid="image-view">Image View</div>;
        });
      }
      if (mimeType === "text/markdown") {
        return Promise.resolve(function MarkdownView() {
          return <div data-testid="markdown-view">Markdown View</div>;
        });
      }
      return Promise.resolve(null);
    }),
  };
});

describe("Browser - Image View Integration", () => {
  const renderBrowser = async (initialPath = "/browse/smb/test-server-1") => {
    const router = createMemoryRouter(
      [
        { path: "/browse/:targetType/:targetId/*", element: <FileBrowser /> },
        { path: "/browse", element: <FileBrowser /> },
        { path: "/login", element: <div>Login Page</div> },
      ],
      { initialEntries: [initialPath] }
    );
    let result: ReturnType<typeof render> | undefined;
    await act(async () => {
      result = render(
        <SambeeThemeProvider>
          <RouterProvider router={router} />
        </SambeeThemeProvider>
      );
    });
    return {
      ...requireTestValue(result),
      router,
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    loadImageBlob.mockResolvedValue(new Blob(["image"], { type: "image/jpeg" }));
    let nextBlobUrl = 0;
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = vi.fn(() => `blob:gallery-image-${nextBlobUrl++}`);
        static revokeObjectURL = vi.fn();
      }
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });

    // Set up authentication
    authSession.setAuthenticated(createMockAuthToken({ access_token: "fake-token", token_type: "bearer" }), false);

    // Mock successful API responses
    mockedApi.getConnections.mockResolvedValue([
      createMockConnection({
        id: "conn-1",
        name: "Test Server",
        slug: "test-server-1",
        type: "smb",
        host: "test.local",
        share_name: "share",
        port: 445,
        username: "user",
        created_at: "2024-01-01T00:00:00Z",
        updated_at: "2024-01-01T00:00:00Z",
      }),
    ]);
  });

  it("pushes gallery images without filename rollback or reloading cached images and restores Back and Forward", async () => {
    mockedApi.listDirectory.mockResolvedValue({
      path: "/",
      total: 2,
      items: ["one.jpg", "two.jpg"].map((name) => ({
        name,
        path: name,
        type: FileType.FILE,
        mime_type: "image/jpeg",
        size: 10,
        is_readable: true,
        is_hidden: false,
      })),
    });
    mockedApi.getFileInfo.mockResolvedValue({ type: FileType.FILE, mime_type: "image/jpeg", size: 10 } as never);
    const { router } = await renderBrowser();
    fireEvent.click(await screen.findByRole("button", { name: /: one\.jpg$/ }, { timeout: FILE_LIST_READY_TIMEOUT_MS }));
    const imageView = await screen.findByTestId("image-view");
    expect(imageView).toHaveAttribute("data-path", "one.jpg");
    await waitFor(() => expect(loadImageBlob).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      expect(imageView).toHaveAttribute("data-cached-images", "11");
      expect(recordFilename).toHaveBeenLastCalledWith("one.jpg");
      expect(recordPending).toHaveBeenLastCalledWith(false);
    });
    expect(loadImageBlob.mock.calls.map(([path]) => path)).toEqual(["one.jpg", "two.jpg"]);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
    recordFilename.mockClear();
    recordPending.mockClear();
    recordPaneRender.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    await waitFor(() => expect(new URLSearchParams(router.state.location.search).get("file")).toBe("smb/test-server-1/two.jpg"));
    await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-path", "two.jpg"));
    await waitFor(() => expect(recordFilename).toHaveBeenLastCalledWith("two.jpg"));
    expect(screen.getByTestId("image-view")).toBe(imageView);
    expect(imageView).toHaveAttribute("data-cached-images", "11");
    expect(
      recordFilename.mock.calls
        .map(([filename]) => filename)
        .filter((filename, index, values) => index === 0 || filename !== values[index - 1])
    ).toEqual(["two.jpg"]);
    expect(loadImageBlob).toHaveBeenCalledTimes(2);
    await act(() => router.navigate(-1));
    await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-path", "one.jpg"));
    expect(screen.getByTestId("image-view")).toBe(imageView);
    expect(screen.getByTestId("image-view")).toHaveAttribute("data-filename", "one.jpg");
    await act(() => router.navigate(1));
    await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-path", "two.jpg"));
    expect(screen.getByTestId("image-view")).toBe(imageView);
    expect(screen.getByTestId("image-view")).toHaveAttribute("data-filename", "two.jpg");
    expect(loadImageBlob).toHaveBeenCalledTimes(2);
    expect(recordPending.mock.calls.flat()).not.toContain(true);
    expect(recordPaneRender).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close image" }));
    await waitFor(() => expect(screen.queryByTestId("image-view")).not.toBeInTheDocument());
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    await act(() => router.navigate(-1));
    await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-path", "two.jpg"));
    await act(() => router.navigate(-1));
    await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-path", "one.jpg"));
    await act(() => router.navigate(2));
    await waitFor(() => expect(screen.queryByTestId("image-view")).not.toBeInTheDocument());
  });

  it("prunes the snapshot and replaces the route with next, previous, or no image", async () => {
    let names = ["a.jpg", "b.jpg", "c.jpg"];
    mockedApi.listDirectory.mockImplementation(async () => ({
      path: "/",
      total: names.length,
      items: names.map((name) => ({
        name,
        path: name,
        type: FileType.FILE,
        mime_type: "image/jpeg",
        is_readable: true,
        is_hidden: false,
      })),
    }));
    mockedApi.removeFile.mockImplementation(async (_, path) => {
      names = names.filter((name) => name !== path);
    });
    const { router } = await renderBrowser();
    fireEvent.click(await screen.findByRole("button", { name: /: b\.jpg$/ }, { timeout: FILE_LIST_READY_TIMEOUT_MS }));
    expect(await screen.findByTestId("image-view")).toHaveAttribute("data-filename", "b.jpg");
    await waitFor(() => expect(recordFilename).toHaveBeenLastCalledWith("b.jpg"));
    const remove = async (beforeConfirm?: () => void) => {
      fireEvent.click(await screen.findByRole("button", { name: "Delete viewed image" }));
      const dialog = within(await screen.findByRole("dialog", { name: "Delete file" }));
      beforeConfirm?.();
      fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    };
    mockedApi.getFileInfo.mockClear();
    await remove(() => recordFilename.mockClear());
    await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-filename", "c.jpg"));
    await waitFor(() => expect(recordFilename).toHaveBeenLastCalledWith("c.jpg"));
    expect(recordFilename.mock.calls.flat()).not.toContain("b.jpg");
    expect(router.state.historyAction).toBe("REPLACE");
    await remove();
    await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-filename", "a.jpg"));
    expect(router.state.historyAction).toBe("REPLACE");
    await remove();
    await waitFor(() => expect(screen.queryByTestId("image-view")).not.toBeInTheDocument());
    expect(router.state.historyAction).toBe("REPLACE");
    expect(mockedApi.removeFile.mock.calls).toEqual([
      ["conn-1", "b.jpg"],
      ["conn-1", "c.jpg"],
      ["conn-1", "a.jpg"],
    ]);
    expect(mockedApi.getFileInfo).not.toHaveBeenCalled();
    await act(() => router.navigate(-1));
    expect(router.state.location.search).toBe("");
  });

  it("keeps older history entries and reports a deleted image as missing on Back", async () => {
    mockedApi.listDirectory.mockResolvedValue({
      path: "/",
      total: 2,
      items: ["b.jpg", "c.jpg"].map((name) => ({
        name,
        path: name,
        type: FileType.FILE,
        mime_type: "image/jpeg",
        is_readable: true,
        is_hidden: false,
      })),
    });
    mockedApi.removeFile.mockResolvedValue(undefined);
    const { router } = await renderBrowser();
    fireEvent.click(await screen.findByRole("button", { name: /: b\.jpg$/ }, { timeout: FILE_LIST_READY_TIMEOUT_MS }));
    await screen.findByTestId("image-view");
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-path", "c.jpg"));
    fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
    await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-path", "b.jpg"));
    fireEvent.click(screen.getByRole("button", { name: "Delete viewed image" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Delete file" }));
    mockedApi.getFileInfo.mockClear();
    fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-path", "c.jpg"));
    expect(mockedApi.getFileInfo).not.toHaveBeenCalled();

    await act(() => router.navigate(-1));
    expect(screen.getByTestId("image-view")).toHaveAttribute("data-path", "c.jpg");
    mockedApi.getFileInfo.mockRejectedValueOnce({ response: { status: 404, data: { detail: { code: "item_not_found" } } } });
    await act(() => router.navigate(-1));
    expect(new URLSearchParams(router.state.location.search).get("file")).toBe("smb/test-server-1/b.jpg");
    expect(await screen.findByText('File "b.jpg" was not found. It may have been moved or deleted.')).toBeVisible();
  });

  it.each([
    { survivor: "a.jpg", revisitDeletedImage: false },
    { survivor: "c.jpg", revisitDeletedImage: false },
    { survivor: "a.jpg", revisitDeletedImage: true },
  ])(
    "prunes a pending delete after Back ($survivor, new entry for the deleted image: $revisitDeletedImage)",
    async ({ survivor, revisitDeletedImage }) => {
      let names = ["a.jpg", "b.jpg", "c.jpg"];
      mockedApi.listDirectory.mockImplementation(async () => ({
        path: "/",
        total: names.length,
        items: names.map((name) => ({
          name,
          path: name,
          type: FileType.FILE,
          mime_type: "image/jpeg",
          size: 10,
          is_readable: true,
          is_hidden: false,
        })),
      }));
      let finishDeletion: (() => void) | undefined;
      mockedApi.removeFile.mockImplementationOnce(async (_, path) => {
        await new Promise<void>((resolve) => {
          finishDeletion = resolve;
        });
        names = names.filter((name) => name !== path);
      });

      const { router } = await renderBrowser();
      fireEvent.click(await screen.findByRole("button", { name: `File: ${survivor}` }, { timeout: FILE_LIST_READY_TIMEOUT_MS }));
      await screen.findByTestId("image-view");
      const towardDeleted = survivor === "a.jpg" ? "Next image" : "Previous image";
      fireEvent.click(screen.getByRole("button", { name: towardDeleted }));
      await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-filename", "b.jpg"));
      fireEvent.click(screen.getByRole("button", { name: "Delete viewed image" }));
      const dialog = within(await screen.findByRole("dialog", { name: "Delete file" }));
      fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
      expect(mockedApi.removeFile).toHaveBeenCalledExactlyOnceWith("conn-1", "b.jpg");

      await act(() => router.navigate(-1));
      await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-filename", survivor));
      if (revisitDeletedImage) {
        fireEvent.click(screen.getByRole("button", { name: towardDeleted }));
        await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-path", "b.jpg"));
      }
      const activeEntry = router.state.location;
      mockedApi.getFileInfo.mockClear();
      mockedApi.getFileInfo.mockRejectedValueOnce({ response: { status: 404, data: { detail: { code: "item_not_found" } } } });
      await act(async () => requireTestValue(finishDeletion)());
      expect(router.state.location).toBe(activeEntry);

      if (!revisitDeletedImage) {
        expect(screen.getByTestId("image-view")).toHaveAttribute("data-filename", survivor);
        expect(mockedApi.getFileInfo).not.toHaveBeenCalled();
        await act(() => router.navigate(1));
      }
      expect(await screen.findByText('File "b.jpg" was not found. It may have been moved or deleted.')).toBeVisible();
      await act(() => router.navigate(-1));
      await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-filename", survivor));
      fireEvent.click(screen.getByRole("button", { name: towardDeleted }));
      await waitFor(() =>
        expect(screen.getByTestId("image-view")).toHaveAttribute("data-filename", survivor === "a.jpg" ? "c.jpg" : "a.jpg")
      );
      expect(mockedApi.getFileInfo).toHaveBeenCalledTimes(1);
    }
  );

  it.each(["separate events", "batched events", "batched reversal"])(
    "keeps distinct history entries for rapid gallery moves in %s",
    async (timing) => {
      mockedApi.listDirectory.mockResolvedValue({
        path: "/",
        total: 3,
        items: ["one.jpg", "two.jpg", "three.jpg"].map((name) => ({
          name,
          path: name,
          type: FileType.FILE,
          mime_type: "image/jpeg",
          size: 10,
          is_readable: true,
          is_hidden: false,
        })),
      });
      const { router } = await renderBrowser();
      fireEvent.click(await screen.findByRole("button", { name: /: one\.jpg$/ }, { timeout: FILE_LIST_READY_TIMEOUT_MS }));
      await screen.findByTestId("image-view");
      const moveTwice = () => {
        fireEvent.click(screen.getByRole("button", { name: "Next image" }));
        fireEvent.click(screen.getByRole("button", { name: timing === "batched reversal" ? "Previous image" : "Next image" }));
      };
      if (timing !== "separate events") {
        act(moveTwice);
      } else {
        moveTwice();
      }
      const expectSelection = async (filename: string) => {
        await waitFor(() => {
          expect(screen.getByTestId("image-view")).toHaveAttribute("data-path", filename);
          expect(screen.getByTestId("image-view")).toHaveAttribute("data-filename", filename);
          expect(new URLSearchParams(router.state.location.search).get("file")).toBe(`smb/test-server-1/${filename}`);
        });
      };
      const finalFilename = timing === "batched reversal" ? "one.jpg" : "two.jpg";
      await expectSelection(finalFilename);
      await act(() => router.navigate(-1));
      await expectSelection("three.jpg");
      await act(() => router.navigate(-1));
      await expectSelection("one.jpg");
      await act(() => router.navigate(2));
      await expectSelection(finalFilename);
    }
  );

  it("shows the selected image error and retries without retaining the previous filename", async () => {
    mockedApi.listDirectory.mockResolvedValue({
      path: "",
      total: 2,
      items: ["one.jpg", "two.jpg"].map((name) => ({
        name,
        path: name,
        type: FileType.FILE,
        mime_type: "image/jpeg",
        size: 10,
        is_readable: true,
        is_hidden: false,
      })),
    });
    mockedApi.getFileInfo.mockResolvedValue({ type: FileType.FILE, mime_type: "image/jpeg", size: 10 } as never);
    let rejectSelectedImage: ((reason: unknown) => void) | undefined;
    const selectedImageRequest = new Promise<Blob>((_resolve, reject) => {
      rejectSelectedImage = reject;
    });
    loadImageBlob.mockImplementation(async (path: string) => {
      if (path === "two.jpg") return selectedImageRequest;
      return new Blob(["image"], { type: "image/jpeg" });
    });
    await renderBrowser();
    fireEvent.click(await screen.findByRole("button", { name: /: one\.jpg$/ }, { timeout: FILE_LIST_READY_TIMEOUT_MS }));
    await screen.findByTestId("image-view");
    await waitFor(() => expect(loadImageBlob).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-path", "two.jpg"));
    await act(async () => {
      requireTestValue(rejectSelectedImage)({ response: { status: 404, data: { detail: { code: "item_not_found" } } } });
    });
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(screen.getByTestId("image-view")).toHaveAttribute("data-path", "two.jpg");
      expect(screen.getByTestId("image-view")).toHaveAttribute("data-filename", "two.jpg");
    });
    const attempts = loadImageBlob.mock.calls.length;
    loadImageBlob.mockResolvedValue(new Blob(["restored image"], { type: "image/jpeg" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(loadImageBlob.mock.calls.length).toBeGreaterThan(attempts);
  });

  it("restores an unchanged routed index when Back immediately follows an optimistic gallery move", async () => {
    mockedApi.listDirectory.mockResolvedValue({
      path: "/",
      total: 2,
      items: ["one.jpg", "two.jpg"].map((name) => ({
        name,
        path: name,
        type: FileType.FILE,
        mime_type: "image/jpeg",
        size: 10,
        is_readable: true,
        is_hidden: false,
      })),
    });
    mockedApi.getFileInfo.mockResolvedValue({ type: FileType.FILE, mime_type: "image/jpeg", size: 10 } as never);
    const { router } = await renderBrowser();
    fireEvent.click(await screen.findByRole("button", { name: /: one\.jpg$/ }, { timeout: FILE_LIST_READY_TIMEOUT_MS }));
    await screen.findByTestId("image-view");
    await waitFor(() => expect(loadImageBlob).toHaveBeenCalledTimes(2));
    let backNavigation: Promise<void> | undefined;
    const unsubscribe = router.subscribe(({ location }) => {
      if (new URLSearchParams(location.search).get("file") === "smb/test-server-1/two.jpg") {
        unsubscribe();
        backNavigation = router.navigate(-1);
      }
    });

    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    await act(async () => backNavigation);

    expect(new URLSearchParams(router.state.location.search).get("file")).toBe("smb/test-server-1/one.jpg");
    await waitFor(() => expect(screen.getByTestId("image-view")).toHaveAttribute("data-filename", "one.jpg"));
    expect(loadImageBlob).toHaveBeenCalledTimes(2);
  });

  it("renders image view when clicking on image file", async () => {
    // Mock browse response with single image file
    mockedApi.listDirectory.mockResolvedValue({
      path: "/",
      items: [
        {
          name: "image1.jpg",
          path: "/image1.jpg",
          type: FileType.FILE,
          size: 1024,
          modified_at: "2024-01-01T00:00:00Z",
          mime_type: "image/jpeg",
          is_readable: true,
          is_hidden: false,
        },
      ],
      total: 1,
    });

    await renderBrowser();

    // Wait for files to load
    await waitFor(() => {
      const elements = screen.getAllByText("image1.jpg");
      expect(elements.length).toBeGreaterThan(0);
    });
    const imageButtons = screen.getAllByRole("button", { name: /image1\.jpg/i });
    const imageFile = imageButtons[0];

    // Click on the image file
    fireEvent.click(requireTestValue(imageFile));

    // Image view should open
    const view = await screen.findByTestId("image-view");
    expect(view).toBeInTheDocument();
  });

  it("enables gallery mode when directory has multiple images", async () => {
    // Mock browse response with multiple images
    mockedApi.listDirectory.mockResolvedValue({
      path: "/photos",
      items: [
        {
          name: "image1.jpg",
          path: "/photos/image1.jpg",
          type: FileType.FILE,
          size: 1024,
          modified_at: "2024-01-01T00:00:00Z",
          mime_type: "image/jpeg",
          is_readable: true,
          is_hidden: false,
        },
        {
          name: "image2.png",
          path: "/photos/image2.png",
          type: FileType.FILE,
          size: 2048,
          modified_at: "2024-01-01T00:00:00Z",
          mime_type: "image/png",
          is_readable: true,
          is_hidden: false,
        },
        {
          name: "image3.gif",
          path: "/photos/image3.gif",
          type: FileType.FILE,
          size: 3072,
          modified_at: "2024-01-01T00:00:00Z",
          mime_type: "image/gif",
          is_readable: true,
          is_hidden: false,
        },
        {
          name: "document.pdf",
          path: "/photos/document.pdf",
          type: FileType.FILE,
          size: 4096,
          modified_at: "2024-01-01T00:00:00Z",
          mime_type: "application/pdf",
          is_readable: true,
          is_hidden: false,
        },
      ],
      total: 4,
    });

    await renderBrowser();

    // Wait for files to load and click second image (image2.png)
    const imageFile = await screen.findByText("image2.png");
    fireEvent.click(imageFile);

    // Image view should open
    const view = await screen.findByTestId("image-view");
    expect(view).toBeInTheDocument();
  });

  it("does not show gallery mode for single image", async () => {
    // Mock browse response with single image file
    mockedApi.listDirectory.mockResolvedValue({
      path: "/",
      items: [
        {
          name: "single-photo.jpg",
          path: "/single-photo.jpg",
          type: FileType.FILE,
          size: 1024,
          modified_at: "2024-01-01T00:00:00Z",
          mime_type: "image/jpeg",
          is_readable: true,
          is_hidden: false,
        },
      ],
      total: 1,
    });

    await renderBrowser();

    // Wait for files to load
    await waitFor(() => {
      const elements = screen.getAllByText("single-photo.jpg");
      expect(elements.length).toBeGreaterThan(0);
    });
    const imageButtons = screen.getAllByRole("button", { name: /single-photo\.jpg/i });
    const imageFile = imageButtons[0];

    // Click on the image file
    fireEvent.click(requireTestValue(imageFile));

    // Image view should open
    const view = await screen.findByTestId("image-view");
    expect(view).toBeInTheDocument();
  });

  it("opens image view in dialog when image is clicked", async () => {
    mockedApi.listDirectory.mockResolvedValue({
      items: [
        {
          name: "photo.jpg",
          type: FileType.FILE,
          path: "/photo.jpg",
          size: 1024 * 1024,
          modified_at: "2024-01-01T00:00:00Z",
          mime_type: "image/jpeg",
          is_readable: true,
          is_hidden: false,
        },
      ],
      path: "/",
      total: 1,
    });

    await renderBrowser();

    // Wait for files to load and click image
    await waitFor(() => {
      const elements = screen.getAllByText("photo.jpg");
      expect(elements.length).toBeGreaterThan(0);
    });
    const imageButtons = screen.getAllByRole("button", { name: /photo\.jpg/i });
    const imageFile = imageButtons[0];
    fireEvent.click(requireTestValue(imageFile));

    // Wait for view to open
    const view = await screen.findByTestId("image-view");
    expect(view).toBeInTheDocument();
  });

  it("still supports markdown view for backward compatibility", async () => {
    mockedApi.listDirectory.mockResolvedValue({
      items: [
        {
          name: "readme.md",
          type: FileType.FILE,
          path: "/readme.md",
          size: 2048,
          modified_at: "2024-01-01T00:00:00Z",
          mime_type: "text/markdown",
          is_readable: true,
          is_hidden: false,
        },
      ],
      path: "/",
      total: 1,
    });

    await renderBrowser();

    // Wait for files to load
    await waitFor(() => {
      const elements = screen.getAllByText("readme.md");
      expect(elements.length).toBeGreaterThan(0);
    });
    const markdownButtons = screen.getAllByRole("button", { name: /readme\.md/i });
    const markdownFile = markdownButtons[0];

    // Click on the markdown file
    fireEvent.click(requireTestValue(markdownFile));

    // Markdown view should open
    const view = await screen.findByTestId("markdown-view");
    expect(view).toBeInTheDocument();
  });
});
