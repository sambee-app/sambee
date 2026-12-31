import { useEffect, useRef, useState } from "react";

interface AutomaticCheckOptions {
  /** True while the results must not change, and while there is nothing to check. */
  paused: boolean;
  /** True while a check, or another update of the same data, runs. */
  running: boolean;
  /** The time from the end of a check to the next one in milliseconds. `null`: only the user starts checks. */
  pause: number | null;
  /** Must make `running` true. */
  check: () => void;
}

/**
 * Finds changes by other programs: it repeats a check while the page is visible, and does one immediately when the user
 * returns to the window. This works with all servers and drives, because it does not need their change notifications.
 */
export function useAutomaticCheck({ paused, running, pause, check }: AutomaticCheckOptions): void {
  const latestCheck = useRef(check);
  latestCheck.current = check;
  const isStarted = useRef(false);
  const end = useRef(0);
  /** Starts the effects again after each check, also if the check ended before the next render. */
  const [checks, setChecks] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Each check has its own end.
  useEffect(() => {
    if (running) return;
    end.current = performance.now();
    isStarted.current = false;
  }, [running, checks]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The next pause starts after each check.
  useEffect(() => {
    if (paused || running || pause === null) return;
    const run = () => {
      // Two events can report the same return to the window.
      if (isStarted.current || document.visibilityState !== "visible") return;
      isStarted.current = true;
      latestCheck.current();
      setChecks((count) => count + 1);
    };
    // After the pause in a hidden page, the next check runs when the page is visible again.
    const timer = window.setTimeout(run, Math.max(0, end.current + pause - performance.now()));
    window.addEventListener("focus", run);
    document.addEventListener("visibilitychange", run);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", run);
      document.removeEventListener("visibilitychange", run);
    };
  }, [paused, running, pause, checks]);
}
