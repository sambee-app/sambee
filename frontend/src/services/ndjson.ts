const LINE_FEED = 10;

/** `too-large`: one record is longer than the limit. `invalid`: a record is not valid JSON. */
export class NdjsonError extends Error {
  constructor(
    readonly code: "too-large" | "invalid",
    options?: ErrorOptions
  ) {
    super(code === "too-large" ? "A record of the response is too large." : "The response contains invalid data.", options);
    this.name = "NdjsonError";
  }
}

/**
 * Read one JSON value for each line. The caller must check the values. If the caller stops early, the response is
 * cancelled, so that the server can stop too.
 */
export async function* readNdjson(body: ReadableStream<Uint8Array>, maximumRecordBytes: number): AsyncGenerator<unknown, void, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = new Uint8Array(0);
  let recordBytes = 0;
  let finished = false;

  const append = (fragment: Uint8Array) => {
    const nextSize = recordBytes + fragment.byteLength;
    if (nextSize > maximumRecordBytes) throw new NdjsonError("too-large");
    if (nextSize > buffer.byteLength) {
      const enlarged = new Uint8Array(Math.min(maximumRecordBytes, Math.max(buffer.byteLength * 2, nextSize)));
      enlarged.set(buffer.subarray(0, recordBytes));
      buffer = enlarged;
    }
    buffer.set(fragment, recordBytes);
    recordBytes = nextSize;
  };
  const parse = (): unknown => {
    if (recordBytes === 0) throw new NdjsonError("invalid");
    try {
      return JSON.parse(decoder.decode(buffer.subarray(0, recordBytes)));
    } catch (error) {
      throw new NdjsonError("invalid", { cause: error });
    } finally {
      recordBytes = 0;
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      let start = 0;
      for (let end = value.indexOf(LINE_FEED); end >= 0; end = value.indexOf(LINE_FEED, start)) {
        append(value.subarray(start, end));
        yield parse();
        start = end + 1;
      }
      append(value.subarray(start));
    }
    if (recordBytes > 0) yield parse();
    finished = true;
  } finally {
    // An errored stream rejects cancel() with its stored error. The caller already gets the original failure.
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
