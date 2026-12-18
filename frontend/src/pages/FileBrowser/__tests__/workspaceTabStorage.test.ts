import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCurrentBrowserSession } from "../../../services/accountSession";
import { authSession } from "../../../services/authSession";
import { createMockAuthToken } from "../../../test/fixtures/users";
import { mockWebLocks } from "../../../test/mocks/webLocks";
import { randomUuid } from "../../../utils/randomUuid";
import type { BrowseRouteTarget } from "../routing";
import { createEmptyTabSession } from "../tabSessions";
import {
  CLOSED_WORKSPACE_TAB_BUDGET_BYTES,
  claimWorkspaceTabs,
  getStoredWorkspaceRoute,
  getWorkspaceBrowseIdentity,
  LEGACY_PANE_TABS_KEY,
  type PersistedWorkspaceTabsRecord,
  readFreshWorkspace,
  readWorkspacePageIds,
  resetPaneTabsStorageStateForTesting,
  resolveRestoredWorkspaceTabs,
  stageWorkspaceCopy,
  WORKSPACE_COPY_PREFIX,
  WORKSPACE_PAGE_HISTORY_KEY,
  WORKSPACE_PAGE_ID_KEY,
  WORKSPACE_TAB_CHANNEL,
  WORKSPACE_TAB_RECORD_PREFIX,
  type WorkspaceTabState,
} from "../workspaceTabStorage";

const target = (path: string): BrowseRouteTarget => ({ kind: "smb", targetId: "demo", path });
const route = (left: BrowseRouteTarget | null = null) => ({ left, right: null, activePaneId: "left" as const });
const key = (pageId: string | null) => WORKSPACE_TAB_RECORD_PREFIX + pageId;
const connections = [{ id: "smb-id", slug: "demo" }];
const tab = (id: string, connectionId = "smb-id", currentPath = id) => createEmptyTabSession(id, { connectionId, currentPath });
const state: WorkspaceTabState = {
  paneMode: "dual",
  activePaneId: "right",
  connections,
  leftTabs: [
    { ...tab("folder"), viewMode: "list" },
    tab("drive", "local-drive:d"),
    {
      ...tab("zip", "local-drive:d", "Downloads"),
      archiveLocation: { providerId: "zip", archivePath: "Downloads/data.zip", virtualPath: "docs" },
      sortBy: "size",
      sortDirection: "desc",
      viewMode: "details",
    },
    tab("missing", "missing-smb:unavailable"),
  ],
  leftSelectedTabId: "zip",
  rightTabs: [tab("right")],
  rightSelectedTabId: "right",
  fallbackTargets: new Map([["missing", { kind: "smb", targetId: "unavailable", path: "missing" }]]),
};

function seed(pageId: string, updatedAt: number, path = pageId, userScope: string | null = "alice") {
  const record: PersistedWorkspaceTabsRecord = {
    schemaVersion: 2,
    userScope,
    updatedAt,
    paneMode: "single",
    activePaneId: "left",
    left: { selectedTabId: "one", tabs: [{ id: "one", ...target(path) }] },
    right: null,
  };
  localStorage.setItem(key(pageId), JSON.stringify(record));
  return record;
}

describe("workspace tab storage", () => {
  const owners: AbortController[] = [];
  function start(incoming = route(), scope: string | null = authSession.getUserId()) {
    const owner = new AbortController();
    owners.push(owner);
    return { result: claimWorkspaceTabs(scope, incoming, owner.signal), close: () => owner.abort() };
  }
  const open = (incoming = route()) => start(incoming).result;

  beforeEach(() => {
    mockWebLocks();
    resetPaneTabsStorageStateForTesting();
    localStorage.clear();
    sessionStorage.clear();
    history.replaceState(null, "");
    authSession.setAuthenticated(createMockAuthToken({ user_id: "alice" }), false);
  });

  afterEach(() => {
    for (const owner of owners.splice(0)) owner.abort();
    authSession.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("writes compact descriptors only to localStorage and restores both panes through the page reference", async () => {
    history.replaceState({ usr: { caller: true }, key: "router", idx: 4 }, "");
    const original = start();
    const claim = await original.result;
    claim.save(state, vi.fn());
    expect(Object.keys(sessionStorage)).toEqual([WORKSPACE_PAGE_ID_KEY]);
    expect(history.state).toEqual({ usr: { caller: true }, key: "router", idx: 4, [WORKSPACE_PAGE_HISTORY_KEY]: [claim.pageId] });
    expect(claim.record?.left.tabs).toEqual([
      { id: "folder", kind: "smb", targetId: "demo", path: "folder", viewMode: "list" },
      { id: "drive", kind: "local", targetId: "d", path: "drive" },
      {
        id: "zip",
        kind: "local",
        targetId: "d",
        archive: { sourcePath: "Downloads/data.zip", virtualPath: "docs" },
        sortBy: "size",
        sortDirection: "desc",
        viewMode: "details",
      },
      { id: "missing", kind: "smb", targetId: "unavailable", path: "missing" },
    ]);
    original.close();
    sessionStorage.clear();
    const reload = await open();
    expect(reload.pageId).toBe(claim.pageId);
    expect(reload.fromClosed).toBe(false);
    expect(reload.record).toEqual(JSON.parse(localStorage.getItem(key(claim.pageId))!));
    const restored = resolveRestoredWorkspaceTabs(reload.record!, route(), connections);
    expect([...restored.left.sessions.values()]).toEqual(state.leftTabs.map((entry) => ({ ...entry, unmonitoredWhileHidden: true })));
    expect(restored.left.selectedTabId).toBe("zip");
    expect(restored.right?.orderedIds).toEqual(["right"]);
    expect(restored.unresolvedTargets).toEqual(state.fallbackTargets);
  });

  it("copies a live page to a new ID and saves each copy independently", async () => {
    const original = await open();
    original.save(state, vi.fn());
    const duplicate = await open();
    expect(duplicate.pageId).not.toBe(original.pageId);
    expect(duplicate.record?.left).toEqual(original.record?.left);
    duplicate.save({ ...state, leftTabs: [tab("copy")], leftSelectedTabId: "copy" }, vi.fn());
    expect(JSON.parse(localStorage.getItem(key(original.pageId))!).left.tabs).toHaveLength(4);
    expect(JSON.parse(localStorage.getItem(key(duplicate.pageId))!).left.tabs).toHaveLength(1);
  });

  function stage(next: WorkspaceTabState = state) {
    const url = stageWorkspaceCopy(next);
    if (!url) throw new Error("Missing workspace launch URL");
    const id = new URL(url, window.location.origin).searchParams.get("workspace-copy");
    if (!id) throw new Error("Missing workspace launch ID");
    return { id, key: WORKSPACE_COPY_PREFIX + id };
  }

  function startCopy(id: string, isCurrent = () => true) {
    const owner = new AbortController();
    owners.push(owner);
    return {
      claim: claimWorkspaceTabs(authSession.getUserId(), route(), owner.signal, { copy: { id, isCurrent } }),
      close: () => owner.abort(),
    };
  }

  it("copies compact folder tabs without the selected search and consumes the snapshot only on commit", async () => {
    seed("closed", Date.now());
    const next = {
      ...state,
      leftTabs: [...state.leftTabs, { ...tab("search"), searchTitle: "Search results 1" }],
      leftSelectedTabId: "search",
    };
    const launch = stage(next);
    const first = startCopy(launch.id);
    const provisional = await first.claim;
    expect(provisional.record?.left.selectedTabId).toBe("folder");
    expect(provisional.record?.left.tabs.map(({ id }) => id)).toEqual(["folder", "drive", "zip", "missing"]);
    expect(provisional.record?.right?.selectedTabId).toBe("right");
    expect(readWorkspacePageIds()).toEqual([]);
    first.close();
    expect(localStorage.getItem(key(provisional.pageId))).toBeNull();
    expect(localStorage.getItem(launch.key)).not.toBeNull();

    const claim = await startCopy(launch.id).claim;
    claim.finishCopy();
    expect(claim.copyFailed).toBe(false);
    expect(readWorkspacePageIds()).toEqual([claim.pageId]);
    expect(localStorage.getItem(launch.key)).toBeNull();
    expect(localStorage.getItem(key("closed"))).not.toBeNull();
  });

  it.each(["expired", "malformed"] as const)("removes an %s snapshot after rejection or on a later launch", async (kind) => {
    const snapshot = () => {
      const { id, key } = stage();
      const record = JSON.parse(localStorage.getItem(key)!);
      record.updatedAt -= 30 * 60 * 1000;
      localStorage.setItem(key, kind === "expired" ? JSON.stringify(record) : "{");
      return { id, key };
    };
    const rejected = snapshot();
    const claim = await startCopy(rejected.id).claim;
    expect(claim.copyFailed).toBe(true);
    expect(localStorage.getItem(rejected.key)).not.toBeNull();
    claim.finishCopy();
    expect(localStorage.getItem(rejected.key)).toBeNull();

    const abandoned = snapshot();
    const next = stage();
    expect(localStorage.getItem(abandoned.key)).toBeNull();
    expect(localStorage.getItem(next.key)).not.toBeNull();
  });

  it("does not adopt a record stored under an invalid launch ID", async () => {
    const staged = stage();
    const id = "not-a-launch-id";
    const invalidKey = WORKSPACE_COPY_PREFIX + id;
    localStorage.setItem(invalidKey, localStorage.getItem(staged.key)!);
    const claim = await startCopy(id).claim;
    expect(claim.copyFailed).toBe(true);
    expect(localStorage.getItem(key(claim.pageId))).toBeNull();
    claim.finishCopy();
    expect(localStorage.getItem(staged.key)).not.toBeNull();
  });

  it("gives two receivers independent records if both read the snapshot before cleanup", async () => {
    const launch = stage();
    const [first, second] = await Promise.all([startCopy(launch.id).claim, startCopy(launch.id).claim]);
    expect(first.record?.left).toEqual(second.record?.left);
    expect(first.pageId).not.toBe(second.pageId);
    first.finishCopy();
    second.finishCopy();
    expect(localStorage.getItem(launch.key)).toBeNull();
    first.save({ ...state, leftTabs: [tab("only-in-first")], leftSelectedTabId: "only-in-first" }, vi.fn());
    expect(first.record?.left.tabs).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(key(second.pageId))!).left.tabs).toHaveLength(state.leftTabs.length);
  });

  it("does not write or consume a staged copy if clearance is lost while acquiring ownership", async () => {
    const launch = stage();
    const request = navigator.locks.request.bind(navigator.locks);
    let current = true;
    vi.spyOn(navigator.locks, "request").mockImplementation((name, options, callback) => {
      current = false;
      return request(name, options, callback);
    });
    const claim = await startCopy(launch.id, () => current).claim;
    expect(claim.record).toBeNull();
    expect(localStorage.getItem(key(claim.pageId))).toBeNull();
    expect(localStorage.getItem(launch.key)).not.toBeNull();
  });

  it.each(["getItem", "setItem"] as const)("starts fresh if copy storage %s throws", async (method) => {
    const launch = stage();
    seed("closed", Date.now());
    seed("stale", Date.now());
    sessionStorage.setItem(WORKSPACE_PAGE_ID_KEY, "stale");
    const failure = vi.spyOn(localStorage, method).mockImplementation(() => {
      throw new DOMException("Unavailable", "SecurityError");
    });
    const attempt = startCopy(launch.id);
    const claim = await attempt.claim;
    claim.finishCopy();
    expect(claim.copyFailed).toBe(true);
    expect(claim.record).toBeNull();
    const fresh = readFreshWorkspace();
    expect(fresh).toEqual({ userScope: "alice", pageId: claim.pageId });
    attempt.close();
    failure.mockRestore();
    sessionStorage.setItem(WORKSPACE_PAGE_ID_KEY, "stale");
    const owner = new AbortController();
    owners.push(owner);
    const reloaded = await claimWorkspaceTabs("alice", route(), owner.signal, { fresh });
    expect(reloaded.record).toBeNull();
    reloaded.save(state, vi.fn());
    expect(readWorkspacePageIds()).toContain(reloaded.pageId);
    expect(readFreshWorkspace()).toBeNull();
  });

  it.each([
    { receiver: "alice", keepMarker: false },
    { receiver: "bob", keepMarker: true },
  ])("preserves the marker only if it belongs to another account when $receiver adopts a copy", async ({ receiver, keepMarker }) => {
    const failed = startCopy(randomUuid());
    const failedClaim = await failed.claim;
    failedClaim.finishCopy();
    const marker = { userScope: "alice", pageId: failedClaim.pageId };
    expect(readFreshWorkspace()).toEqual(marker);
    failed.close();

    authSession.setAuthenticated(createMockAuthToken({ user_id: receiver }), false);
    const launch = stage();
    const claim = await startCopy(launch.id).claim;
    expect(claim.copyFailed).toBe(false);
    claim.finishCopy();

    expect(readFreshWorkspace()).toEqual(keepMarker ? marker : null);
    expect(localStorage.getItem(launch.key)).toBeNull();
  });

  it("does not consume another account's snapshot and removes only the signed-out account's copies", async () => {
    const alice = stage();
    authSession.setAuthenticated(createMockAuthToken({ user_id: "bob" }), false);
    const bob = stage();
    const claim = await startCopy(alice.id).claim;
    claim.finishCopy();
    expect(claim.copyFailed).toBe(true);
    expect(localStorage.getItem(alice.key)).not.toBeNull();
    clearCurrentBrowserSession();
    expect(localStorage.getItem(alice.key)).not.toBeNull();
    expect(localStorage.getItem(bob.key)).toBeNull();
  });

  it("removes all signed-out snapshots even if storage reorders its keys after a removal", () => {
    const first = stage();
    const second = stage();
    authSession.setAuthenticated(createMockAuthToken({ user_id: "bob" }), false);
    const foreign = stage();
    authSession.setAuthenticated(createMockAuthToken({ user_id: "alice" }), false);

    const initialKeys = [first.key, second.key, foreign.key];
    vi.spyOn(localStorage, "key").mockImplementation((index) => {
      const remaining = initialKeys.filter((key) => localStorage.getItem(key) !== null);
      if (remaining.length !== initialKeys.length) remaining.reverse();
      return remaining[index] ?? null;
    });

    clearCurrentBrowserSession();
    expect(localStorage.getItem(first.key)).toBeNull();
    expect(localStorage.getItem(second.key)).toBeNull();
    expect(localStorage.getItem(foreign.key)).not.toBeNull();
  });

  it("prefers the URL match, then the newest available record, without sharing a claim", async () => {
    seed("older-match", 1, "match");
    seed("newest", 2);
    const [one, two] = await Promise.all([open(route(target("match"))), open(route(target("match")))]);
    expect([one.pageId, two.pageId]).toEqual(["older-match", "newest"]);
    expect(one.fromClosed && two.fromClosed).toBe(true);
  });

  it("restores each expired window's own background tabs when both windows have the same URL", async () => {
    const incoming = route(target("shared"));
    const recordA = seed("window-a", 1, "shared");
    const recordB = seed("window-b", 2, "shared");
    recordA.left.tabs.push({ id: "background-a", ...target("Private folder A") });
    recordB.left.tabs.push({ id: "background-b", ...target("Private folder B") });
    localStorage.setItem(key("window-a"), JSON.stringify(recordA));
    localStorage.setItem(key("window-b"), JSON.stringify(recordB));

    // Simulate two windows with shared localStorage and independent session and history state.
    async function expire(pageId: string) {
      sessionStorage.setItem(WORKSPACE_PAGE_ID_KEY, pageId);
      history.replaceState({ [WORKSPACE_PAGE_HISTORY_KEY]: pageId }, "");
      const owner = start(incoming);
      expect((await owner.result).pageId).toBe(pageId);
      authSession.clear();
      owner.close();
      const anonymous = start(incoming);
      expect((await anonymous.result).pageId).not.toBe(pageId);
      (await anonymous.result).save(state, vi.fn());
      const expired = { session: sessionStorage.getItem(WORKSPACE_PAGE_ID_KEY)!, history: history.state };
      anonymous.close();
      authSession.setAuthenticated(createMockAuthToken({ user_id: "alice" }), false);
      return expired;
    }

    const windowA = await expire("window-a");
    const windowB = await expire("window-b");

    // Window A signs in first. A fallback based on recency would select window B.
    sessionStorage.setItem(WORKSPACE_PAGE_ID_KEY, windowA.session);
    history.replaceState(null, "");
    const restoredA = await open(incoming);
    expect(restoredA.pageId).toBe("window-a");
    expect(restoredA.fromClosed).toBe(false);
    expect(restoredA.record?.left.tabs).toEqual(recordA.left.tabs);
    expect(readWorkspacePageIds()[0]).toBe("window-a");

    // Window B also gets its own tabs when only browser history survives.
    sessionStorage.clear();
    history.replaceState(windowB.history, "");
    const restoredB = await open(incoming);
    expect(restoredB.pageId).toBe("window-b");
    expect(restoredB.fromClosed).toBe(false);
    expect(restoredB.record?.left.tabs).toEqual(recordB.left.tabs);
  });

  it("selects an existing folder or adds a new one when claiming a closed workspace", async () => {
    const record = seed("closed", 1);
    record.left.tabs.push({ id: "background", ...target("background") });
    const existing = resolveRestoredWorkspaceTabs(record, route(target("background")), connections, true);
    expect(existing.left.selectedTabId).toBe("background");
    expect(existing.left.orderedIds).toEqual(["one", "background"]);
    const added = resolveRestoredWorkspaceTabs(record, route(target("bookmark")), connections, true);
    expect(added.left.orderedIds).toHaveLength(3);
    expect(added.left.sessions.get(added.left.selectedTabId)?.currentPath).toBe("bookmark");
    expect(added.left.sessions.get("one")?.currentPath).toBe("closed");
    const reload = resolveRestoredWorkspaceTabs(record, route(target("bookmark")), connections);
    expect(reload.left.orderedIds).toEqual(["one", "background"]);
    expect(reload.left.sessions.get("one")?.currentPath).toBe("bookmark");
  });

  it("isolates user scopes, retains records on auth clear, and broadcasts only explicit sign-out", async () => {
    seed("foreign", 3, "private", "bob");
    seed("closed", 1);
    sessionStorage.setItem(WORKSPACE_PAGE_ID_KEY, "foreign");
    const live = await open();
    expect(live.pageId).toBe("closed");
    seed("second", 2);
    const listener = new BroadcastChannel(WORKSPACE_TAB_CHANNEL);
    try {
      const message = new Promise((resolve) => listener.addEventListener("message", (event) => resolve(event.data), { once: true }));
      authSession.clear();
      expect(localStorage.getItem(key("closed"))).not.toBeNull();
      authSession.setAuthenticated(createMockAuthToken({ user_id: "alice" }), false);
      clearCurrentBrowserSession();
      expect(await message).toEqual({ type: "sign-out", userScope: "alice" });
      authSession.setAuthenticated(createMockAuthToken({ user_id: "alice" }), false);
      live.save(state, vi.fn());
      expect(localStorage.getItem(key("closed"))).toBeNull();
      expect(localStorage.getItem(key("second"))).toBeNull();
      expect(localStorage.getItem(key("foreign"))).not.toBeNull();
    } finally {
      listener.close();
    }
  });

  it("keeps more than 50 small closed workspaces when they fit the account's budget", async () => {
    const closedCount = 64;
    for (let index = 0; index <= closedCount; index += 1) seed(`small-${index}`, index);
    const owner = await open();
    expect(owner.pageId).toBe(`small-${closedCount}`);
    expect(localStorage.length).toBe(closedCount + 1);
  });

  it("prunes oldest closed workspaces until the account fits its budget, excluding live and foreign records", async () => {
    seed("live", 0, "x".repeat(CLOSED_WORKSPACE_TAB_BUDGET_BYTES / 2));
    sessionStorage.setItem(WORKSPACE_PAGE_ID_KEY, "live");
    await open();
    seed("foreign", 0, "x".repeat(CLOSED_WORKSPACE_TAB_BUDGET_BYTES / 2), "bob");
    seed("oldest", 1);
    seed("next-oldest", 2);
    const remaining = seed("recent", 3, "");
    const remainingLength = key("recent").length + JSON.stringify(remaining).length;
    remaining.left.tabs[0]!.path = "x".repeat(CLOSED_WORKSPACE_TAB_BUDGET_BYTES / 2 - remainingLength);
    localStorage.setItem(key("recent"), JSON.stringify(remaining));
    seed("claim", 4, "match");
    sessionStorage.clear();
    history.replaceState(null, "");

    expect((await open(route(target("match")))).pageId).toBe("claim");
    expect(localStorage.getItem(key("oldest"))).toBeNull();
    expect(localStorage.getItem(key("next-oldest"))).toBeNull();
    expect(localStorage.getItem(key("recent"))).not.toBeNull();
    expect(localStorage.getItem(key("live"))).not.toBeNull();
    expect(localStorage.getItem(key("foreign"))).not.toBeNull();
  });

  it("preserves the last saved workspace and closed workspaces when a save exceeds quota", async () => {
    seed("live", 0);
    seed("foreign", 0, "private", "bob");
    seed("oldest", 1);
    seed("recent", 2);
    sessionStorage.setItem(WORKSPACE_PAGE_ID_KEY, "live");
    const owner = await open();
    const getSavedRecords = () => ["live", "foreign", "oldest", "recent"].map((id) => localStorage.getItem(key(id)));
    const originalRecords = getSavedRecords();
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    const notify = vi.fn();
    const next = { ...state, leftTabs: [tab("new")], leftSelectedTabId: "new" };
    owner.save(next, notify);
    expect(notify).toHaveBeenCalledWith(true);
    expect(owner.record?.left.selectedTabId).toBe("new");
    expect(getSavedRecords()).toEqual(originalRecords);

    setItem.mockRestore();
    notify.mockClear();
    owner.save(next, notify);
    expect(localStorage.getItem(key("live"))).toContain('"selectedTabId":"new"');
    expect(getSavedRecords().slice(1)).toEqual(originalRecords.slice(1));
    expect(notify).not.toHaveBeenCalled();
  });

  it("migrates schema 1 in its saved order and derives the same workspace route identity", async () => {
    const incoming = route(target("Reports"));
    const identity = getWorkspaceBrowseIdentity(incoming);
    const legacyTab = (id: string, path: string) => ({
      id,
      location: { target: target(path), connectionId: "smb-id", physicalPath: path, archiveLocation: null },
      sortBy: "name",
      sortDirection: "asc",
    });
    sessionStorage.setItem(
      LEGACY_PANE_TABS_KEY,
      JSON.stringify({
        schemaVersion: 1,
        userScope: "alice",
        workspaceRouteIdentity: identity,
        paneMode: "single",
        activePaneId: "left",
        left: { orderedIds: ["a", "b"], selectedTabId: "b", tabs: [legacyTab("b", "Reports"), legacyTab("a", "")] },
        right: null,
      })
    );
    const claim = await open(incoming);
    expect(claim.record?.left.tabs.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(getWorkspaceBrowseIdentity(getStoredWorkspaceRoute(claim.record!))).toBe(identity);
    expect(sessionStorage.getItem(LEGACY_PANE_TABS_KEY)).toBeNull();
    expect(localStorage.getItem(key(claim.pageId))).not.toContain("workspaceRouteIdentity");
  });

  it("keeps an over-budget workspace whose page cannot answer a channel liveness query", async () => {
    Object.defineProperty(navigator, "locks", { value: undefined });
    const frozenRecord = seed("frozen", 1, "x".repeat(CLOSED_WORKSPACE_TAB_BUDGET_BYTES / 2));
    sessionStorage.setItem(WORKSPACE_PAGE_ID_KEY, "frozen");
    const frozen = await open();
    seed("closed", 2, "match");
    sessionStorage.clear();
    history.replaceState(null, "");

    // Drop replies to model a page that cannot respond until it resumes.
    const { postMessage } = BroadcastChannel.prototype;
    const channelSend = vi.spyOn(BroadcastChannel.prototype, "postMessage").mockImplementation(function (this: BroadcastChannel, data) {
      if (data.type !== "liveness-reply") postMessage.call(this, data);
    });
    expect((await open(route(target("match")))).pageId).toBe("closed");
    expect(channelSend).toHaveBeenCalledWith(expect.objectContaining({ type: "liveness-reply", pageId: "frozen" }));
    expect(localStorage.getItem(key("frozen"))).toBe(JSON.stringify(frozenRecord));
    channelSend.mockRestore();

    frozen.save({ ...state, leftTabs: [tab("resumed")], leftSelectedTabId: "resumed" }, vi.fn());
    expect(localStorage.getItem(key("frozen"))).toContain('"selectedTabId":"resumed"');
  });

  it("uses channel liveness on plain HTTP and stops saving on a remote sign-out", async () => {
    Object.defineProperty(navigator, "locks", { value: undefined });
    const live = await open();
    live.save(state, vi.fn());
    sessionStorage.removeItem(WORKSPACE_PAGE_ID_KEY);
    history.replaceState(null, "");
    const newcomer = await open();
    expect(newcomer.pageId).not.toBe(live.pageId);
    expect(newcomer.record).toBeNull();
    const remote = new BroadcastChannel(WORKSPACE_TAB_CHANNEL);
    try {
      remote.postMessage({ type: "sign-out", userScope: "alice" });
      await vi.waitFor(() => expect(localStorage.getItem(key(live.pageId))).toBeNull());
      live.save(state, vi.fn());
      newcomer.save(state, vi.fn());
      expect(localStorage.length).toBe(0);
    } finally {
      remote.close();
    }
  });
});
