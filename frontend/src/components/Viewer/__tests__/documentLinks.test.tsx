import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveRelativePath } from "../../../bases/noteFiles";
import { noteIndexClient } from "../../../bases/noteIndexClient";
import type { LinkedFiles } from "../../../bases/noteIndexProtocol";
import { ContentProviderRegistryContext } from "../../../pages/FileBrowser/contentProviders";
import apiService from "../../../services/api";
import { createStorageBackedTestContentProviderRegistry } from "../../../test/helpers";
import { SambeeThemeProvider } from "../../../theme";
import { FileType } from "../../../types";
import { createLimiter, findHeading, markdownTarget, wikiTarget } from "../documentLinks";
import MarkdownViewer from "../MarkdownViewer";

vi.mock("../../../pages/FileBrowser/viewerPreferences", async () => {
  const { getCompatibleViewerIds } = await import("../../../utils/FileTypeRegistry");
  return { findViewerId: async (name: string) => getCompatibleViewerIds(name, "")[0] };
});

const DOCUMENT = "Vault/Notes/A.md";

describe("targets of links", () => {
  it.each([
    ["Vault/Notes", "B.md", "Vault/Notes/B.md"],
    ["Vault/Notes", "../Images/./a.png", "Vault/Images/a.png"],
    ["Vault/Notes", "..\\B.md", "Vault/B.md"],
    ["Vault/Notes", "/B.md", "B.md"],
    ["Vault", "../../secret.md", null],
    ["", "../secret.md", null],
    ["Vault", "..", null],
  ])("resolves %j + %j", (folder, target, expected) => {
    expect(resolveRelativePath(folder, target)).toBe(expected);
  });

  it("does not open addresses with a protocol or paths outside the connection", () => {
    for (const url of ["https://x.test/a.md", "javascript:alert(1)", "file:///etc/passwd", "//host/a.md", "#here", "../../../a.md"]) {
      expect(markdownTarget(DOCUMENT, url)).toBeNull();
    }
  });

  it("decodes the address and keeps the heading", () => {
    expect(markdownTarget(DOCUMENT, "../My%20note.md#Part%201")).toMatchObject({ candidates: ["Vault/My note.md"], heading: "Part 1" });
    expect(markdownTarget(DOCUMENT, "Note")?.candidates).toEqual(["Vault/Notes/Note", "Vault/Notes/Note.md"]);
  });

  it("looks for a note first, but for an image with its complete name", () => {
    expect(wikiTarget(DOCUMENT, { target: "B", heading: null })).toMatchObject({
      name: "B",
      candidates: ["Vault/Notes/B.md", "Vault/Notes/B"],
    });
    expect(wikiTarget(DOCUMENT, { target: "a.png", heading: null }).candidates[0]).toBe("Vault/Notes/a.png");
    expect(wikiTarget(DOCUMENT, { target: "../B", heading: null }).name).toBeNull();
  });

  it("finds a heading by its ID and by its text", () => {
    const root = document.createElement("div");
    root.innerHTML = '<h1 id="sambee-markdown-part-1">Part 1</h1><h2 id="x">Über uns</h2>';
    expect(findHeading(root, "part-1")?.tagName).toBe("H1");
    expect(findHeading(root, "über UNS")?.tagName).toBe("H2");
    expect(findHeading(root, "other")).toBeNull();
  });

  it("finds a footnote, and the start of the document", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p>Text</p><ol><li id="user-content-fn-1">Note</li></ol>';
    expect(findHeading(root, "user-content-fn-1")?.tagName).toBe("LI");
    expect(findHeading(root, "")).toBe(root);
    expect(findHeading(root, "top")).toBe(root);
    root.innerHTML = "<h2>Top</h2>";
    expect(findHeading(root, "top")?.tagName).toBe("H2");
  });
});

it("runs only a limited number of tasks at the same time", async () => {
  const limit = createLimiter(2);
  let running = 0;
  let maximum = 0;
  const task = async () => {
    running += 1;
    maximum = Math.max(maximum, running);
    await Promise.resolve();
    running -= 1;
  };
  await Promise.all([limit(task), limit(task), limit(() => Promise.reject(new Error("x"))).catch(() => {}), limit(task), limit(task)]);
  expect(maximum).toBe(2);
  expect(running).toBe(0);
});

describe("links and images in the Markdown viewer", () => {
  const onOpenFile = vi.fn();
  const missing = (path: string) =>
    Object.assign(new Error(path), { isAxiosError: true, response: { status: 404, data: { detail: { code: "item_not_found" } } } });
  const existing = new Set<string>();
  const query = vi.spyOn(noteIndexClient, "query");
  /** `known` is the stored list of the vault. */
  const answer = (linked: LinkedFiles, known: readonly string[] | null = null) =>
    query.mockImplementation(async (type) => (type === "find-known" ? known : linked) as never);

  beforeEach(() => {
    vi.clearAllMocks();
    existing.clear();
    vi.spyOn(apiService, "getFileInfo").mockImplementation(async (_connection, path) => {
      if (!existing.has(path)) throw missing(path);
      return { name: path, path, type: FileType.FILE, is_readable: true, is_hidden: false };
    });
    vi.spyOn(apiService, "getImageBlob").mockImplementation(async (_connection, path) => {
      if (!existing.has(path)) throw missing(path);
      return new Blob([path], { type: "image/png" });
    });
    URL.createObjectURL = vi.fn(() => "blob:image");
    URL.revokeObjectURL = vi.fn();
  });

  async function open(text: string) {
    vi.spyOn(apiService, "getFileContent").mockImplementation(async (_connection, path) => {
      if (path !== DOCUMENT && !existing.has(path)) throw missing(path);
      return path === DOCUMENT ? text : path;
    });
    const view = render(
      <SambeeThemeProvider>
        <ContentProviderRegistryContext.Provider value={createStorageBackedTestContentProviderRegistry()}>
          <MarkdownViewer
            connectionId="conn1"
            path={DOCUMENT}
            onClose={() => {}}
            navigation={{ mode: "view", onModeChange: () => {}, onGuardChange: () => {}, onOpenFile }}
          />
        </ContentProviderRegistryContext.Provider>
      </SambeeThemeProvider>
    );
    await screen.findByText(/^Start/);
    return { user: userEvent.setup(), ...view };
  }

  it("opens a relative link next to the document", async () => {
    existing.add("Vault/B c.md");
    const { user } = await open("Start [there](../B%20c.md#Part)");
    await user.click(screen.getByRole("link", { name: "there" }));
    await waitFor(() =>
      expect(onOpenFile).toHaveBeenCalledWith({
        connectionId: "conn1",
        path: "Vault/B c.md",
        viewerId: "markdown",
        heading: "Part",
        loaded: { document: expect.objectContaining({ text: "Vault/B c.md" }), size: undefined, modifiedAt: undefined },
      })
    );
    expect(query).not.toHaveBeenCalled();
  });

  it("shows a heading of the same document without a new history entry", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const { user } = await open("Start [there](#%C3%BCber-uns) [lost](#lost)\n\n## Über uns");
    const address = window.location.href;
    await user.click(screen.getByRole("link", { name: "there" }));
    expect(scrollIntoView.mock.contexts).toEqual([screen.getByRole("heading", { name: "Über uns" })]);
    await user.click(screen.getByRole("link", { name: "lost" }));
    expect(await screen.findByText('This file has no heading "lost".')).toBeInTheDocument();
    expect(window.location.href).toBe(address);
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it("finds a note by its name in the vault, also from a property", async () => {
    existing.add("Vault/Other/B.md");
    answer({ status: "found", paths: ["Vault/Other/B.md"] });
    const { user } = await open('---\nsee: "[[B]]"\n---\nStart [[B#Part|text]] `[[code]]`');
    expect(screen.queryByRole("link", { name: "code" })).toBeNull();
    await user.click(within(screen.getByTestId("note-properties")).getByRole("link", { name: "B" }));
    await waitFor(() => expect(onOpenFile).toHaveBeenCalledWith(expect.objectContaining({ path: "Vault/Other/B.md", heading: null })));
    await user.click(screen.getByRole("link", { name: "text" }));
    await waitFor(() => expect(onOpenFile).toHaveBeenLastCalledWith(expect.objectContaining({ heading: "Part" })));
  });

  it("opens a known note with its text only, and looks again if the note moved", async () => {
    existing.add("Vault/Other/B.md");
    answer({ status: "found", paths: ["Vault/Moved/B.md"] }, ["Vault/Other/B.md"]);
    const { user } = await open("Start [[B]]");
    await user.click(screen.getByRole("link", { name: "B" }));
    await waitFor(() => expect(onOpenFile).toHaveBeenCalledWith(expect.objectContaining({ path: "Vault/Other/B.md" })));
    expect(apiService.getFileInfo).toHaveBeenCalledTimes(1);

    existing.clear();
    existing.add("Vault/Moved/B.md");
    await user.click(screen.getByRole("link", { name: "B" }));
    await waitFor(() => expect(onOpenFile).toHaveBeenLastCalledWith(expect.objectContaining({ path: "Vault/Moved/B.md" })));
    expect(query).toHaveBeenLastCalledWith("find-linked", expect.objectContaining({ missing: "Vault/Other/B.md" }));
  });

  it("lets the user select one of several files", async () => {
    existing.add("Vault/2/B.md");
    answer({ status: "found", paths: ["Vault/1/B.md", "Vault/2/B.md"] });
    const { user } = await open("Start [[B]]");
    await user.click(screen.getByRole("link", { name: "B" }));
    await user.click(await screen.findByRole("button", { name: "Vault/2/B.md" }));
    await waitFor(() => expect(onOpenFile).toHaveBeenCalledWith(expect.objectContaining({ path: "Vault/2/B.md" })));
  });

  it.each<[LinkedFiles, RegExp]>([
    [{ status: "none", vault: true }, /no file with the name "B" in this vault/],
    [{ status: "none", vault: false }, /only in Obsidian vaults/],
    [{ status: "failed", problem: "platform-unsupported" }, /local drives on a Mac/],
    [{ status: "failed", problem: "companion-update" }, /Update Sambee Companion/],
    [{ status: "failed", problem: "connection" }, /Check the connection/],
  ])("explains %j", async (linked, message) => {
    answer(linked);
    const { user } = await open("Start [[B]]");
    await user.click(screen.getByRole("link", { name: "B" }));
    expect(await screen.findByText(message)).toBeVisible();
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it("loads images of the connection and releases them", async () => {
    existing.add("Vault/Images/a.png").add("Vault/Files/b.png");
    answer({ status: "found", paths: ["Vault/Files/b.png"] });
    const { unmount } = await open("Start ![first](../Images/a.png) ![[b.png|300]] ![outside](https://x.test/c.png)");
    const first = await screen.findByAltText("first");
    expect(first).toHaveAttribute("src", "blob:image");
    expect(await screen.findByAltText("b.png")).toHaveAttribute("width", "300");
    expect(screen.getByAltText("outside")).toHaveAttribute("src", "https://x.test/c.png");
    act(() => unmount());
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it("shows the image that the stored list finds, and looks again if it moved", async () => {
    existing.add("Vault/a.png").add("Vault/Notes/a.png").add("Vault/Moved/b.png");
    query.mockImplementation(async (type, request) => {
      const name = "target" in request ? request.target : null;
      if (type === "find-known") return [`Vault/${name}`] as never;
      return { status: "found", paths: [`Vault/Moved/${name}`] } as never;
    });
    await open("Start ![[a.png]] ![[b.png]]");
    expect(await screen.findByAltText("a.png")).toHaveAttribute("src", "blob:image");
    expect(await screen.findByAltText("b.png")).toHaveAttribute("src", "blob:image");
    const requested = vi.mocked(apiService.getImageBlob).mock.calls.map(([, path]) => path);
    expect(requested).toContain("Vault/a.png");
    expect(requested).not.toContain("Vault/Notes/a.png");
    expect(requested.filter((path) => path.endsWith("b.png"))).toEqual(["Vault/b.png", "Vault/Notes/b.png", "Vault/Moved/b.png"]);
    expect(query).toHaveBeenLastCalledWith("find-linked", expect.objectContaining({ target: "b.png", missing: "Vault/b.png" }));
  });

  it("shows a placeholder for a missing image", async () => {
    await open("Start ![plan](missing.png)");
    expect(await screen.findByRole("img", { name: "The image plan could not be loaded." })).toHaveTextContent("plan");
  });
});
