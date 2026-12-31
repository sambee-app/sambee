/** A base looks for changes by other programs again and again. This must not load the server or the connection much. */
export const AUTOMATIC_CHECK = {
  /** The pause is this number of times as long as the last listing, so checks never use more than 5 % of the time. */
  PAUSE_FACTOR: 20,
  MIN_PAUSE_MS: 3_000,
  PAUSE_AFTER_FAILURE_MS: 30_000,
  SLOW_LISTING_MS: 1_000,
  /** One slow listing can be an accident, for example while the server wakes up. */
  SLOW_LISTINGS: 2,
} as const;

/**
 * Decides from the duration of each listing how often an open base looks for changes. If the listings are slow, only the
 * user starts them. This stays until the base closes, so that the button for this does not appear and disappear.
 */
export class CheckPause {
  private slowListings = 0;
  private pause: number | null = AUTOMATIC_CHECK.MIN_PAUSE_MS;

  /** The time from the end of a check to the next one in milliseconds, or `null` if there must be no automatic check. */
  get value(): number | null {
    return this.pause;
  }

  /** `duration` is `null` if a listing failed, or if its duration is not known. */
  listed(duration: number | null): void {
    if (duration === null || this.pause === null) return;
    const { MIN_PAUSE_MS, PAUSE_FACTOR, SLOW_LISTING_MS, SLOW_LISTINGS } = AUTOMATIC_CHECK;
    if (duration <= SLOW_LISTING_MS) {
      this.slowListings = 0;
      this.pause = Math.max(MIN_PAUSE_MS, duration * PAUSE_FACTOR);
      return;
    }
    this.slowListings += 1;
    // The next listing confirms soon if the user must start the checks.
    this.pause = this.slowListings < SLOW_LISTINGS ? MIN_PAUSE_MS : null;
  }
}
