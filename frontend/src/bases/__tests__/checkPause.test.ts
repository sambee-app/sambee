import { beforeEach, describe, expect, it } from "vitest";
import { AUTOMATIC_CHECK, CheckPause } from "../checkPause";

const { MIN_PAUSE_MS, SLOW_LISTING_MS } = AUTOMATIC_CHECK;
const SLOW_MS = SLOW_LISTING_MS + 1;

describe("CheckPause", () => {
  let pause: CheckPause;
  const list = (...durations: (number | null)[]) => {
    for (const duration of durations) pause.listed(duration);
    return pause.value;
  };
  beforeEach(() => {
    pause = new CheckPause();
  });

  it.each([
    [10, 3_000],
    [150, 3_000],
    [500, 10_000],
    [1_000, 20_000],
  ])("waits longer after a longer listing: %i ms", (duration, expected) => {
    expect(list(duration)).toBe(expected);
  });

  it("forgets a single slow listing, and confirms it soon", () => {
    expect(list(60_000)).toBe(MIN_PAUSE_MS);
    expect(list(400, SLOW_MS)).toBe(MIN_PAUSE_MS);
  });

  it("stops the automatic checks after two slow listings, until the base closes", () => {
    expect(list(SLOW_MS, SLOW_MS)).toBeNull();
    expect(list(10, 10, 10)).toBeNull();
  });

  it("ignores a listing without a duration", () => {
    expect(list(500, null)).toBe(10_000);
    expect(list(SLOW_MS, null, SLOW_MS)).toBeNull();
  });
});
