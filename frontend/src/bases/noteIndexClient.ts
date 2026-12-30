import { useCallback, useSyncExternalStore } from "react";
import api from "../services/api";
import { authSession } from "../services/authSession";
import { isLocalDrive } from "../services/backendRouter";
import { logger } from "../services/logger";
import { NoteCache } from "./noteCache";
import type { NoteIndexQueries, NoteIndexRequest, NoteIndexResponse, NoteLocation } from "./noteIndexProtocol";
import { EMPTY_NOTE_INDEX, type NoteIndexState } from "./noteIndexState";
import { isNotePath } from "./noteScan";

const LOG_COMPONENT = "note-index";
/** Without sign-in, all users of the browser are the same person for the server. */
const ANONYMOUS_ACCOUNT = "anonymous";

const currentAccount = (): string => authSession.getUserId() ?? ANONYMOUS_ACCOUNT;
const locationKey = ({ connectionId, path }: NoteLocation): string => `${connectionId}\n${path}`;

interface Watch {
  id: number;
  location: NoteLocation;
  state: NoteIndexState;
  listeners: Set<() => void>;
}

/** The page side of the note index. The worker starts with the first use and stops when the account changes. */
class NoteIndexClient {
  private worker: Worker | null = null;
  private account: string | null = null;
  private lastId = 0;
  private readonly watches = new Map<string, Watch>();
  private readonly answers = new Map<number, (answer: unknown) => void>();

  constructor() {
    // After a sign-out or an expired session, no note data stays in memory.
    authSession.subscribeToIdentity(() => {
      if (this.worker && this.account !== currentAccount()) this.stop();
    });
  }

  /** Starts an update if this session has no complete result for the vault of the file. */
  watch(location: NoteLocation, listener: () => void): () => void {
    const key = locationKey(location);
    let watch = this.watches.get(key);
    if (!watch) {
      watch = { id: ++this.lastId, location, state: EMPTY_NOTE_INDEX, listeners: new Set() };
      this.watches.set(key, watch);
    }
    watch.listeners.add(listener);
    if (watch.listeners.size === 1) this.post({ type: "watch", watchId: watch.id, ...location });
    const { id, listeners } = watch;
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0 || this.watches.get(key)?.id !== id) return;
      this.watches.delete(key);
      if (this.worker) this.post({ type: "unwatch", watchId: id });
    };
  }

  getState(location: NoteLocation): NoteIndexState {
    return this.watches.get(locationKey(location))?.state ?? EMPTY_NOTE_INDEX;
  }

  /** Tries again after a problem. The worker ignores this if the result is complete. */
  refresh(location: NoteLocation): void {
    const watch = this.watches.get(locationKey(location));
    if (watch) this.post({ type: "watch", watchId: watch.id, ...location });
  }

  /** Without a worker, no tags are in memory. The next update then finds the changed note. */
  noteSaved(location: NoteLocation): void {
    if (this.worker && isNotePath(location.path)) this.post({ type: "saved", ...location });
  }

  async query<Type extends keyof NoteIndexQueries>(
    type: Type,
    request: NoteIndexQueries[Type]["request"]
  ): Promise<NoteIndexQueries[Type]["answer"] | null> {
    const requestId = ++this.lastId;
    return new Promise((resolve) => {
      this.answers.set(requestId, (answer) => resolve(answer as NoteIndexQueries[Type]["answer"] | null));
      if (!this.post({ type, requestId, ...request } as NoteIndexRequest)) this.answer(requestId, null);
    });
  }

  /** Clears the memory. The data on disk stays for the next sign-in of the same account. */
  stop(): void {
    this.worker?.terminate();
    this.worker = null;
    this.account = null;
    for (const requestId of [...this.answers.keys()]) this.answer(requestId, null);
    for (const watch of this.watches.values()) this.setState(watch, EMPTY_NOTE_INDEX);
  }

  private answer(requestId: number, answer: unknown): void {
    this.answers.get(requestId)?.(answer);
    this.answers.delete(requestId);
  }

  private setState(watch: Watch, state: NoteIndexState): void {
    watch.state = state;
    for (const listener of watch.listeners) listener();
  }

  /** Returns false if the browser cannot run the worker. */
  private post(request: NoteIndexRequest): boolean {
    const account = currentAccount();
    if (this.worker && this.account !== account) this.stop();
    try {
      if (!this.worker) {
        this.worker = this.start(account);
        // After a stop, open documents still wait for the state of their vault.
        for (const { id, location } of this.watches.values()) {
          if (request.type === "watch" && request.watchId === id) continue;
          this.worker.postMessage({ type: "watch", watchId: id, ...location } satisfies NoteIndexRequest);
        }
      }
      this.worker.postMessage(request);
      return true;
    } catch (error) {
      logger.error("The note index could not start. Suggestions are not available.", { error }, LOG_COMPONENT);
      return false;
    }
  }

  private start(account: string): Worker {
    const worker = new Worker(new URL("./noteIndex.worker.ts", import.meta.url), { type: "module" });
    this.account = account;
    worker.onmessage = ({ data }: MessageEvent<NoteIndexResponse>) => {
      if (worker === this.worker) this.receive(data);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      if (worker !== this.worker) return;
      logger.error("The note index stopped. Suggestions are not available.", { message: event.message }, LOG_COMPONENT);
      this.stop();
      for (const watch of this.watches.values()) this.setState(watch, { ...EMPTY_NOTE_INDEX, phase: "ready", problem: "connection" });
    };
    worker.postMessage({ type: "start", account } satisfies NoteIndexRequest);
    return worker;
  }

  private receive(response: NoteIndexResponse): void {
    switch (response.type) {
      case "state": {
        const watch = [...this.watches.values()].find(({ id }) => id === response.watchId);
        if (watch) this.setState(watch, response.state);
        return;
      }
      case "answer":
        this.answer(response.requestId, response.answer);
        return;
      case "log":
        logger.warn(response.message, { detail: response.detail }, LOG_COMPONENT);
        return;
      case "prepare":
        void this.prepare(response);
    }
  }

  private async prepare({ prepareId, connectionId, route }: Extract<NoteIndexResponse, { type: "prepare" }>): Promise<void> {
    const { worker } = this;
    let request: Extract<NoteIndexRequest, { type: "prepared" }>["request"] = null;
    try {
      request = await api.prepareNoteScanRequest(connectionId, route);
    } catch (error) {
      logger.warn("A request for notes could not be signed.", { error, connectionId }, LOG_COMPONENT);
    }
    // A new account can use a new worker now. It must not get this request.
    if (worker && worker === this.worker) worker.postMessage({ type: "prepared", prepareId, request } satisfies NoteIndexRequest);
  }
}

export const noteIndexClient = new NoteIndexClient();

const createCache = () =>
  new NoteCache((error) => logger.warn("The stored note data is not available in this browser.", { error }, LOG_COMPONENT));

/** Deletes stored notes that nobody needs. `smbConnectionIds` are all connections that the user has now. */
export async function deleteObsoleteNoteData(smbConnectionIds: readonly string[]): Promise<void> {
  const cache = createCache();
  await cache.deleteObsolete(currentAccount(), {
    isRemoved: (connectionId) => !isLocalDrive(connectionId) && !smbConnectionIds.includes(connectionId),
    now: Date.now(),
  });
  await cache.close();
}

/** Deletes all stored note data of this account in this browser. Returns false if this was not possible. */
export async function clearStoredNoteData(): Promise<boolean> {
  noteIndexClient.stop();
  const cache = createCache();
  const deleted = await cache.deleteAccount(currentAccount());
  await cache.close();
  return deleted;
}

/** The tags of the vault around a file. `location` is `null` while nobody needs them. */
export function useNoteIndex(location: NoteLocation | null): NoteIndexState {
  const connectionId = location?.connectionId;
  const path = location?.path;
  const subscribe = useCallback(
    (listener: () => void) =>
      connectionId === undefined || path === undefined ? () => {} : noteIndexClient.watch({ connectionId, path }, listener),
    [connectionId, path]
  );
  return useSyncExternalStore(subscribe, () =>
    connectionId === undefined || path === undefined ? EMPTY_NOTE_INDEX : noteIndexClient.getState({ connectionId, path })
  );
}
