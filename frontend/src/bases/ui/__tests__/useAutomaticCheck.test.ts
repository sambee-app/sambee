import { act, renderHook } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOMATIC_CHECK } from "../tableConstants";
import { useAutomaticCheck } from "../useAutomaticCheck";

const { PAUSE_MS, PAUSE_FACTOR, PAUSE_AFTER_FAILURE_MS, MAX_PAUSE_MS } = AUTOMATIC_CHECK;
const wait = (milliseconds: number) => act(() => vi.advanceTimersByTime(milliseconds));
const setVisible = (isVisible: boolean) => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(isVisible ? "visible" : "hidden");
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
};

const returnToWindow = () => act(() => void window.dispatchEvent(new Event("focus")));

function start({ running = false } = {}) {
  const check = vi.fn();
  const { result, unmount } = renderHook(() => {
    const [state, setState] = useState({ paused: false, running, failed: false });
    const change = (next: Partial<typeof state>) => setState((current) => ({ ...current, ...next }));
    useAutomaticCheck({
      ...state,
      check: () => {
        change({ running: true });
        check();
      },
    });
    return change;
  });
  const change = (next: Parameters<typeof result.current>[0]) => act(() => result.current(next));
  return { check, change, unmount };
}

describe("useAutomaticCheck", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("repeats the check after a pause, but never while one runs", () => {
    const { check, change, unmount } = start();
    wait(PAUSE_MS - 1);
    expect(check).not.toHaveBeenCalled();
    wait(1);
    expect(check).toHaveBeenCalledTimes(1);
    wait(MAX_PAUSE_MS);
    returnToWindow();
    expect(check).toHaveBeenCalledTimes(1);
    change({ running: false });
    wait(MAX_PAUSE_MS);
    expect(check).toHaveBeenCalledTimes(2);
    unmount();
    wait(MAX_PAUSE_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("continues if a check ends before the next render", () => {
    const { check, change } = start();
    check.mockImplementation(() => change({ running: false }));
    wait(PAUSE_MS);
    wait(PAUSE_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a slow check", 1_000, false, 1_000 * PAUSE_FACTOR],
    ["a very slow check", 60_000, false, MAX_PAUSE_MS],
    ["a failed check", 10, true, PAUSE_AFTER_FAILURE_MS],
  ])("waits longer after %s", (_case, duration, failed, pause) => {
    const { check, change } = start();
    wait(PAUSE_MS);
    wait(duration);
    change({ running: false, failed });
    wait(pause - 1);
    expect(check).toHaveBeenCalledTimes(1);
    wait(1);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("does not wait longer after the first reading of all notes", () => {
    const { check, change } = start({ running: true });
    wait(60_000);
    change({ running: false });
    wait(PAUSE_MS);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("does nothing in a hidden page, and checks one time when the user returns", () => {
    const { check } = start();
    setVisible(false);
    wait(MAX_PAUSE_MS);
    expect(check).not.toHaveBeenCalled();
    act(() => {
      setVisible(true);
      returnToWindow();
    });
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("continues immediately after a break that was longer than the pause", () => {
    const { check, change } = start();
    change({ paused: true });
    wait(PAUSE_MS * 2);
    returnToWindow();
    expect(check).not.toHaveBeenCalled();
    change({ paused: false });
    wait(0);
    expect(check).toHaveBeenCalledTimes(1);
  });
});
