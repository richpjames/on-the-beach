import { describe, expect, it } from "bun:test";

import { createPlaybackGeneration, isCompletedState } from "../../src/lib/musickit-ended";

// MusicKit JS v3's real PlaybackStates values (js-cdn.music.apple.com/musickit/v3).
const states = { none: 0, loading: 1, playing: 2, paused: 3, stopped: 4, ended: 5, completed: 10 };

describe("isCompletedState", () => {
  it("matches the PlaybackStates.completed value when present", () => {
    expect(isCompletedState(10, states)).toBe(true);
    expect(isCompletedState(2, states)).toBe(false);
    expect(isCompletedState(4, states)).toBe(false);
  });

  it("does not treat a per-track ended as the queue finishing", () => {
    // `ended` fires at the end of every track while the SDK's own controller
    // plays the album on; reading it as completion advanced our queue (and
    // hid the player window) at the end of track one.
    expect(isCompletedState(5, states)).toBe(false);
  });

  it("honours the enum's value even when it differs from the numeric fallback", () => {
    expect(isCompletedState(8, { completed: 8 })).toBe(true);
    expect(isCompletedState(10, { completed: 8 })).toBe(false);
  });

  it("falls back to the numeric 10 when the states table is bare or absent", () => {
    expect(isCompletedState(10, {})).toBe(true);
    expect(isCompletedState(5, {})).toBe(false);
    expect(isCompletedState(2, {})).toBe(false);
    expect(isCompletedState(10, undefined)).toBe(true);
    expect(isCompletedState(5, undefined)).toBe(false);
  });
});

describe("createPlaybackGeneration", () => {
  it("notifies for nothing before any playback began", () => {
    const gate = createPlaybackGeneration();
    expect(gate.consumeIfLive()).toBe(false);
  });

  it("notifies once for the live playback, swallowing duplicate completion events", () => {
    const gate = createPlaybackGeneration();
    gate.begin();
    expect(gate.consumeIfLive()).toBe(true);
    expect(gate.consumeIfLive()).toBe(false);
  });

  it("ignores a completion that arrives after teardown retired the generation", () => {
    const gate = createPlaybackGeneration();
    gate.begin();
    gate.retire();
    expect(gate.consumeIfLive()).toBe(false);
  });

  it("notifies again for the next playback after a superseded one", () => {
    const gate = createPlaybackGeneration();
    gate.begin();
    gate.retire(); // a new release took over mid-flight
    gate.begin();
    expect(gate.consumeIfLive()).toBe(true);
  });
});
