/**
 * Pure end-of-playback logic for the Apple Music side of the play queue.
 *
 * Extracted from musickit.svelte.ts — that module uses runes at module scope,
 * so nothing can import it from a unit test — and kept runes-free here, the
 * same way youtube-ended.ts is, so the queue's end detection stays testable.
 */

/**
 * Whether a MusicKit playback state means "the whole queue played through" —
 * the natural-completion signal the app auto-advances on.
 *
 * MusicKit JS v3 has two different finishes: `ended` (5) fires at the end of
 * *every track*, after which the SDK's own controller moves the album queue
 * on to the next item; `completed` (10) is only set once there is no next
 * item left to play. Only the latter means the release is over — reading
 * `ended` as completion made the player window vanish at the end of track
 * one. Defensive lookup, like isPlayingState: prefer the enum's `completed`,
 * fall back to its numeric value if a build omits the table.
 */
export function isCompletedState(
  state: number,
  states: Record<string, number> | undefined,
): boolean {
  const completed = typeof states?.completed === "number" ? states.completed : 10;
  return state === completed;
}

export interface PlaybackGeneration {
  /** A playback began: its end signal is the live one. */
  begin(): void;
  /** Teardown (stop, manual skip, a new release taking over): any end signal
   *  still in flight is now stale. */
  retire(): void;
  /** Whether an arriving end signal belongs to the live playback. Consumes it,
   *  so a burst of duplicate completion events notifies at most once. */
  consumeIfLive(): boolean;
}

/**
 * The stale-signal guard behind auto-advance: every begun playback opens a
 * generation, teardown retires it, and only a completion arriving while its
 * generation is still live invokes the callback. Teardown states a manual skip
 * or a new release causes can never masquerade as natural completion.
 */
export function createPlaybackGeneration(): PlaybackGeneration {
  let playbackGeneration = 0;
  let playingGeneration = -1;
  return {
    begin: () => {
      playbackGeneration += 1;
      playingGeneration = playbackGeneration;
    },
    retire: () => {
      playbackGeneration += 1;
    },
    consumeIfLive: () => {
      if (playingGeneration !== playbackGeneration) return false;
      playingGeneration = -1;
      return true;
    },
  };
}
