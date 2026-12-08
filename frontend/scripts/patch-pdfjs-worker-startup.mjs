import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pdfjsPath = createRequire(require.resolve("react-pdf")).resolve("pdfjs-dist");
const PATCH_MARKER = "Sambee: bound PDF document worker startup.";

function replaceOnce(source, before, after) {
  const index = source.indexOf(before);
  if (index < 0 || source.indexOf(before, index + before.length) >= 0) {
    throw new Error(`Cannot patch PDF.js worker startup in ${pdfjsPath}; review the installed version (${before.trim().split("\n")[0]}).`);
  }
  return source.slice(0, index) + after + source.slice(index + before.length);
}

const source = await readFile(pdfjsPath, "utf8");
if (!source.includes(PATCH_MARKER)) {
  let patched = replaceOnce(
    source,
    `    this._capability.promise.catch(() => {});
    try {
      if (this._worker?.port) {`,
    `    this._capability.promise.catch(() => {});
    this._worker?._cancelStartup();
    try {
      if (this._worker?.port) {`,
  );
  patched = replaceOnce(
    patched,
    `  #webWorker = null;
  static #fakeWorkerId`,
    `  #webWorker = null;
  #cancelPendingWorker = null;
  static #fakeWorkerId`,
  );
  patched = replaceOnce(
    patched,
    `      const terminateEarly = () => {
        ac.abort();
        messageHandler.destroy();`,
    `      const clearStartup = () => {
        clearTimeout(startupTimeout);
        this.#cancelPendingWorker = null;
        ac.abort();
      };
      const terminateEarly = () => {
        clearStartup();
        messageHandler.destroy();`,
  );
  patched = replaceOnce(
    patched,
    `      const ac = new AbortController();
      worker.addEventListener("error", () => {
        if (!this.#webWorker) {`,
    `      const ac = new AbortController();
      // ${PATCH_MARKER}
      const startupTimeout = setTimeout(() => {
        warn("PDF document worker startup timed out. Start the main-thread fallback.");
        terminateEarly();
      }, PORT_CONNECTION_TIMEOUT);
      this.#cancelPendingWorker = terminateEarly;
      worker.addEventListener("error", () => {
        if (!this.#webWorker) {`,
  );
  patched = replaceOnce(
    patched,
    `      messageHandler.on("ready", data => {
        ac.abort();
        if (this.destroyed || !(data instanceof Uint8Array)) {
          terminateEarly();
          return;
        }
        this.#messageHandler = messageHandler;`,
    `      messageHandler.on("ready", data => {
        if (this.destroyed || !(data instanceof Uint8Array)) {
          terminateEarly();
          return;
        }
        clearStartup();
        this.#messageHandler = messageHandler;`,
  );
  patched = replaceOnce(
    patched,
    `  destroy() {
    this.destroyed = true;
    this.#webWorker?.terminate();`,
    `  _cancelStartup() {
    if (!this.#port) {
      this.destroy();
    }
  }
  destroy() {
    this.destroyed = true;
    if (this.#cancelPendingWorker) {
      this.#cancelPendingWorker();
    } else if (!this.#port) {
      this.#capability.reject(new Error("Worker was destroyed"));
    }
    this.#webWorker?.terminate();`,
  );
  await writeFile(pdfjsPath, patched);
}
