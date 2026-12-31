import { useEffect, useRef, useState } from "react";
import { AUTOMATIC_CHECK } from "./tableConstants";

interface AutomaticCheckOptions {
  /** True while the results must not change, and while there is nothing to check. */
  paused: boolean;
  /** True while a check, or another update of the same data, runs. */
  running: boolean;
  /** The last check failed. */
  failed: boolean;
  /** Must make `running` true. */
  check: () => void;
}

/**
 * Finds changes by other programs: it repeats a check while the page is visible, and does one immediately when the user
 * returns to the window. This works with all servers and drives, because it does not need their change notifications.
 */
export function useAutomaticCheck({ paused, running, failed, check }: AutomaticCheckOptions): void {
  const latestCheck = useRef(check);
  latestCheck.current = check;
  /** The start of a check that this hook started. */
  const start = useRef<number | null>(null);
  const last = useRef({ end: 0, duration: 0 });
  /** Starts the effects again after each check, also if the check ended before the next render. */
  const [checks, setChecks] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Each check has its own end.
  useEffect(() => {
    if (running) return;
    const end = performance.now();
    // Other updates can take much longer, for example the first reading of all notes.
    last.current = { end, duration: start.current === null ? last.current.duration : end - start.current };
    start.current = null;
  }, [running, checks]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The next pause starts after each check.
  useEffect(() => {
    if (paused || running) return;
    const run = () => {
      // Two events can report the same return to the window.
      if (start.current !== null || document.visibilityState !== "visible") return;
      start.current = performance.now();
      latestCheck.current();
      setChecks((count) => count + 1);
    };
    const { end, duration } = last.current;
    const shortest = failed ? AUTOMATIC_CHECK.PAUSE_AFTER_FAILURE_MS : AUTOMATIC_CHECK.PAUSE_MS;
    const pause = Math.min(Math.max(shortest, duration * AUTOMATIC_CHECK.PAUSE_FACTOR), AUTOMATIC_CHECK.MAX_PAUSE_MS);
    // After the pause in a hidden page, the next check runs when the page is visible again.
    const timer = window.setTimeout(run, Math.max(0, end + pause - performance.now()));
    window.addEventListener("focus", run);
    document.addEventListener("visibilitychange", run);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", run);
      document.removeEventListener("visibilitychange", run);
    };
  }, [paused, running, failed, checks]);
}
