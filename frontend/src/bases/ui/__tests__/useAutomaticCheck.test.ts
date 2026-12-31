import { act, renderHook } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutomaticCheck } from "../useAutomaticCheck";

const PAUSE_MS = 3_000;
const LONG_MS = 60_000;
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
    const [state, setState] = useState({ paused: false, running, pause: PAUSE_MS as number | null });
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
    wait(LONG_MS);
    returnToWindow();
    expect(check).toHaveBeenCalledTimes(1);
    change({ running: false });
    wait(PAUSE_MS);
    expect(check).toHaveBeenCalledTimes(2);
    unmount();
    wait(LONG_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("continues if a check ends before the next render", () => {
    const { check, change } = start();
    check.mockImplementation(() => change({ running: false }));
    wait(PAUSE_MS);
    wait(PAUSE_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("uses the new pause after each check", () => {
    const { check, change } = start({ running: true });
    wait(LONG_MS);
    change({ running: false, pause: PAUSE_MS * 2 });
    wait(PAUSE_MS * 2 - 1);
    expect(check).not.toHaveBeenCalled();
    wait(1);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("never checks without a pause, also if the user returns to the window", () => {
    const { check, change } = start();
    change({ pause: null });
    wait(LONG_MS);
    returnToWindow();
    expect(check).not.toHaveBeenCalled();
  });

  it("does nothing in a hidden page, and checks one time when the user returns", () => {
    const { check } = start();
    setVisible(false);
    wait(LONG_MS);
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
