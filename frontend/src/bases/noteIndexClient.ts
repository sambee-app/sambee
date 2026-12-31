import { useCallback, useSyncExternalStore } from "react";
import api from "../services/api";
import { authSession } from "../services/authSession";
import { isLocalDrive } from "../services/backendRouter";
import { logger } from "../services/logger";
import type { BaseSessionRequest, BaseSessionResponse } from "./baseSession";
import { NoteCache } from "./noteCache";
import workerUrl from "./noteIndex.worker.ts?worker&url";
import type { NoteIndexQueries, NoteIndexRequest, NoteIndexResponse, NoteLocation, OpenBase } from "./noteIndexProtocol";
import { EMPTY_NOTE_INDEX, type NoteIndexState } from "./noteIndexState";
import { isNotePath } from "./noteScan";
import type { BaseProblem } from "./protocol";

const LOG_COMPONENT = "note-index";
/** Without sign-in, all users of the browser are the same person for the server. */
const ANONYMOUS_ACCOUNT = "anonymous";
/** On a slow connection, the browser needs some seconds to load the script of the worker. */
export const START_LIMIT_MS = 10_000;
/** An expression that needs more time probably never ends, for example a regular expression with too many combinations. */
export const EXPRESSION_LIMIT_MS = 2_000;
/** If the page itself was busy, the messages of the worker arrive before this time. */
export const LATE_MESSAGE_MS = 100;
/** The worker does not run. */
const FAILED_NOTE_INDEX: NoteIndexState = { ...EMPTY_NOTE_INDEX, phase: "ready", problem: "connection" };

const currentAccount = (): string => authSession.getUserId() ?? ANONYMOUS_ACCOUNT;
const locationKey = ({ connectionId, path }: NoteLocation): string => `${connectionId}\n${path}`;

/** Calls `onEnd` if the worker did not send the expected message in time. Returns a function that ends the wait. */
function waitForWorker(limit: number, onEnd: () => void): () => void {
  let timer = setTimeout(() => {
    timer = setTimeout(onEnd, LATE_MESSAGE_MS);
  }, limit);
  return () => clearTimeout(timer);
}

interface Watch {
  id: number;
  location: NoteLocation;
  state: NoteIndexState;
  listeners: Set<() => void>;
}

export interface BaseListener {
  onResponse: (response: Exclude<BaseSessionResponse, { type: "evaluating" }>) => void;
  /** The worker stopped. The base must open again with a new number. */
  onStopped: (problem: BaseProblem) => void;
}

/** The page side of the note index. The worker starts with the first use and stops when the account changes. */
class NoteIndexClient {
  private worker: Worker | null = null;
  private account: string | null = null;
  private lastId = 0;
  private readonly watches = new Map<string, Watch>();
  private readonly answers = new Map<number, (answer: unknown) => void>();
  private readonly bases = new Map<number, BaseListener>();
  /** False until the first message. Then the script of the worker probably did not load. */
  private responded = false;
  private starts = 0;
  /** The last worker did not start in time. Until a worker answers, no question waits for one. */
  private startFailed = false;
  private endStartWait = () => {};
  private endExpressionWait = () => {};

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
      watch = { id: ++this.lastId, location, state: this.startFailed ? FAILED_NOTE_INDEX : EMPTY_NOTE_INDEX, listeners: new Set() };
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

  /** After a save or a deletion. Without a worker, no notes are in memory. The next update then finds the change. */
  noteChanged(location: NoteLocation): void {
    if (this.worker && isNotePath(location.path)) this.post({ type: "note-changed", ...location });
  }

  /** The answer is also `null` if the worker does not run. Then the caller must continue without the index. */
  async query<Type extends keyof NoteIndexQueries>(
    type: Type,
    request: NoteIndexQueries[Type]["request"]
  ): Promise<NoteIndexQueries[Type]["answer"] | null> {
    const requestId = ++this.lastId;
    return new Promise((resolve) => {
      this.answers.set(requestId, (answer) => resolve(answer as NoteIndexQueries[Type]["answer"] | null));
      const isPosted = this.post({ type, requestId, ...request } as NoteIndexRequest);
      // After a failed start, the request starts a new worker for the next questions, but this one does not wait for it.
      if (!isPosted || this.startFailed) this.answer(requestId, null);
    });
  }

  /** Returns the number of the base for all other requests. */
  addBase(listener: BaseListener): number {
    const baseId = ++this.lastId;
    this.bases.set(baseId, listener);
    return baseId;
  }

  /** Opens a base, or updates its text and its notes. */
  openBase(baseId: number, base: OpenBase): void {
    if (this.bases.has(baseId) && !this.post({ type: "open-base", baseId, ...base })) this.stop({ kind: "not-started" });
  }

  postToBase(baseId: number, request: BaseSessionRequest): void {
    if (this.bases.has(baseId)) this.post({ type: "base", baseId, request });
  }

  closeBase(baseId: number): void {
    if (this.bases.delete(baseId) && this.worker) this.post({ type: "close-base", baseId });
  }

  /** Starts again if the worker never sent a message. */
  restartIfSilent(): void {
    if (this.worker && !this.responded) this.stop();
  }

  /** Clears the memory. The data on disk stays for the next sign-in of the same account. */
  stop(problem: BaseProblem = { kind: "stopped" }): void {
    this.endStartWait();
    this.endExpressionWait();
    this.worker?.terminate();
    this.worker = null;
    this.account = null;
    const listeners = [...this.bases.values()];
    this.bases.clear();
    for (const { onStopped } of listeners) onStopped(problem);
    for (const requestId of [...this.answers.keys()]) this.answer(requestId, null);
    for (const watch of this.watches.values()) this.setState(watch, EMPTY_NOTE_INDEX);
  }

  /** The worker does not run, although the page needs it. The next request starts a new one. */
  private fail(): void {
    this.stop({ kind: this.responded ? "stopped" : "not-started" });
    for (const watch of this.watches.values()) this.setState(watch, FAILED_NOTE_INDEX);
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
    const url = new URL(workerUrl, window.location.href);
    // If the first request for the script hangs, the browser lets a second one with the same address wait for it.
    if (this.starts > 0 && !this.responded) url.searchParams.set("restart", String(this.starts));
    this.starts += 1;
    const worker = new Worker(url, { type: "module" });
    this.account = account;
    this.responded = false;
    // Some failures have no error event: the request for the script can hang, and a debugger can pause new workers.
    this.endStartWait = waitForWorker(START_LIMIT_MS, () => {
      logger.error("The note index did not start in time. Bases and suggestions are not available.", {}, LOG_COMPONENT);
      this.startFailed = true;
      this.fail();
    });
    worker.onmessage = ({ data }: MessageEvent<NoteIndexResponse>) => {
      if (worker !== this.worker) return;
      this.endStartWait();
      this.responded = true;
      this.startFailed = false;
      this.receive(data);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      if (worker !== this.worker) return;
      logger.error("The note index stopped. Suggestions are not available.", { message: event.message }, LOG_COMPONENT);
      this.fail();
    };
    worker.postMessage({ type: "start", account } satisfies NoteIndexRequest);
    return worker;
  }

  private receive(response: NoteIndexResponse): void {
    switch (response.type) {
      case "ready":
        return;
      case "state": {
        const watch = [...this.watches.values()].find(({ id }) => id === response.watchId);
        if (watch) this.setState(watch, response.state);
        return;
      }
      case "base":
        if (response.response.type === "evaluating") this.watchExpression(response.response.expression);
        else this.bases.get(response.baseId)?.onResponse(response.response);
        return;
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

  /** Stops the worker if an expression does not end. All other requests to the worker would wait forever, too. */
  private watchExpression(expression: string | null): void {
    this.endExpressionWait();
    if (expression === null) return;
    this.endExpressionWait = waitForWorker(EXPRESSION_LIMIT_MS, () => {
      logger.warn("The note index stopped, because an expression did not end in time.", {}, LOG_COMPONENT);
      this.stop({ kind: "slow", expression });
      // Open documents still need their tags. The next request starts the worker for all of them.
      const [watch] = this.watches.values();
      if (watch) this.post({ type: "watch", watchId: watch.id, ...watch.location });
    });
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
