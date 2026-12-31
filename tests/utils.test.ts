import test from "node:test";
import assert from "node:assert/strict";
import {
  findActiveLyricIndex,
  formatDb,
  formatTime,
  normalizeState,
  stepSpringNeedle,
} from "../src/utils.ts";

test("formatTime formats seconds as MM:SS and handles invalid inputs", () => {
  assert.equal(formatTime(0), "00:00");
  assert.equal(formatTime(-5), "00:00");
  assert.equal(formatTime(Number.NaN), "00:00");
  assert.equal(formatTime(5.9), "00:05");
  assert.equal(formatTime(65), "01:05");
  assert.equal(formatTime(600), "10:00");
});

test("normalizeState normalizes valid states and falls back to stopped", () => {
  assert.equal(normalizeState("playing"), "playing");
  assert.equal(normalizeState(" PAUSED "), "paused");
  assert.equal(normalizeState("STOPPED"), "stopped");
  assert.equal(normalizeState("unknown"), "stopped");
});

test("formatDb formats normalized amplitude to dB scale", () => {
  assert.equal(formatDb(0), "-∞");
  assert.equal(formatDb(0.01), "-∞");
  assert.equal(formatDb(Number.NaN), "-∞");
  assert.equal(formatDb(0.76), "+0.0");
  assert.equal(formatDb(1.0), "+2.4");
});

test("stepSpringNeedle advances toward target and clamps within bounds", () => {
  const needle = { pos: 0, vel: 0 };
  for (let i = 0; i < 120; i++) {
    stepSpringNeedle(needle, 0.8, 1 / 60);
  }
  assert.ok(Math.abs(needle.pos - 0.8) < 0.02);

  const high = { pos: 1.0, vel: 10 };
  stepSpringNeedle(high, 1.0, 0.05);
  assert.ok(high.pos <= 1.06);
});

test("findActiveLyricIndex tracks current line with 0.15s lookahead", () => {
  const lines = [
    { time: 5.0, text: "Line 1" },
    { time: 10.0, text: "Line 2" },
    { time: 15.0, text: "Line 3" },
  ];
  assert.equal(findActiveLyricIndex(lines, 0), -1);
  assert.equal(findActiveLyricIndex(lines, 4.9), 0);
  assert.equal(findActiveLyricIndex(lines, 10.0), 1);
  assert.equal(findActiveLyricIndex(lines, 20.0), 2);
});
