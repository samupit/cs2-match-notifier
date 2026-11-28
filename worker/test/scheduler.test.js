import { test } from "node:test";
import assert from "node:assert/strict";
import { dueReminders, forgetTeam, markOverdueAsSent, parseReminders, sync } from "../src/scheduler.js";

const H = 3600, D = 86400, OFFSETS = [2 * D, 3 * H, 0], GRACE = 20 * 60, T0 = 1_800_000_000;
const m = (start, id = "1", teams = [4608]) => ({ id, start, title: "NaVi vs X (BO3)", event: "Ev", url: "u", teams });
const kinds = (notes) => notes.map((n) => [n.kind, n.offset ?? null]);
const due = (st, t) => kinds(dueReminders(st, t, OFFSETS, GRACE));

test("full lifecycle: 2d, 3h, start - once each", () => {
  const st = {}, start = T0 + 5 * D;
  assert.deepEqual(sync(st, [m(start)], T0, OFFSETS), []);
  assert.deepEqual(due(st, T0), []);
  assert.deepEqual(due(st, start - 2 * D), [["reminder", 2 * D]]);
  assert.deepEqual(due(st, start - 2 * D + 30), []);
  assert.deepEqual(due(st, start - 3 * H), [["reminder", 3 * H]]);
  assert.deepEqual(due(st, start + 10), [["start", 0]]);
  assert.deepEqual(due(st, start + 60), []);
});

test("match announced late gets one heads-up", () => {
  const st = {};
  sync(st, [m(T0 + H)], T0, OFFSETS);
  assert.deepEqual(due(st, T0), [["reminder", 3 * H]]);
});

test("first run ignores past results", () => {
  const st = {};
  sync(st, [m(T0 - 5 * H)], T0, OFFSETS);
  assert.deepEqual(due(st, T0), []);
});

test("postponed match: change notice, reminders move to new time", () => {
  const st = {}, start = T0 + 2 * H;
  sync(st, [m(start)], T0, OFFSETS);
  dueReminders(st, T0, OFFSETS, GRACE);
  const neu = start + D;
  const notes = sync(st, [m(neu)], T0 + 60, OFFSETS);
  assert.deepEqual(notes.map((n) => n.kind), ["time_change"]);
  assert.equal(notes[0].oldStart, start);
  assert.deepEqual(due(st, start + 5), []);
  assert.deepEqual(due(st, neu - 3 * H), [["reminder", 3 * H]]);
  assert.deepEqual(due(st, neu), [["start", 0]]);
});

test("moved earlier; sub-minute jitter ignored", () => {
  const st = {}, start = T0 + 3 * D;
  sync(st, [m(start)], T0, OFFSETS);
  assert.deepEqual(sync(st, [m(start + 30)], T0, OFFSETS), []);
  assert.deepEqual(sync(st, [m(T0 + 2 * H)], T0, OFFSETS).map((n) => n.kind), ["time_change"]);
  assert.deepEqual(due(st, T0), []);
  assert.deepEqual(due(st, T0 + 2 * H), [["start", 0]]);
});

test("TBA then announced", () => {
  const st = {};
  sync(st, [m(null)], T0, OFFSETS);
  assert.deepEqual(due(st, T0), []);
  assert.deepEqual(sync(st, [m(T0 + 4 * D)], T0, OFFSETS).map((n) => n.kind), ["time_change"]);
});

test("after an outage: only the latest reminder, no stale start", () => {
  const start = T0 + 5 * D;
  const a = {}; sync(a, [m(start)], T0, OFFSETS);
  assert.deepEqual(due(a, start - H), [["reminder", 3 * H]]);
  const b = {}; sync(b, [m(start)], T0, OFFSETS);
  assert.deepEqual(due(b, start + H), []);
});

test("removed only after 3 missing checks", () => {
  const st = {};
  sync(st, [m(T0 + 3 * D)], T0, OFFSETS);
  assert.deepEqual(sync(st, [], T0, OFFSETS), []);
  assert.deepEqual(sync(st, [], T0, OFFSETS), []);
  assert.deepEqual(sync(st, [], T0, OFFSETS).map((n) => n.kind), ["removed"]);
  assert.deepEqual(st.matches, {});
});

test("unfollowing a team removes only its matches", () => {
  const st = {};
  sync(st, [m(T0 + D, "1", [1]), m(T0 + D, "2", [1, 2]), m(T0 + D, "3", [2])], T0, OFFSETS);
  forgetTeam(st, 1);
  assert.deepEqual(Object.keys(st.matches).sort(), ["2", "3"]);
});

test("changing reminder settings doesn't fire overdue reminders", () => {
  const st = {}, start = T0 + 12 * H;
  sync(st, [m(start)], T0, OFFSETS);
  const newOffsets = [D, 6 * H, 0];
  markOverdueAsSent(st, T0, newOffsets);
  assert.deepEqual(kinds(dueReminders(st, T0, newOffsets, GRACE)), []);
  assert.deepEqual(kinds(dueReminders(st, start - 6 * H, newOffsets, GRACE)), [["reminder", 6 * H]]);
});

test("parseReminders validation", () => {
  assert.deepEqual(parseReminders("3h, 2d"), [2 * D, 3 * H]);
  assert.deepEqual(parseReminders("1d12h,30m"), [D + 12 * H, 30 * 60]);
  assert.throws(() => parseReminders("2x"));
  assert.throws(() => parseReminders("1m"));
  assert.throws(() => parseReminders("30d"));
  assert.throws(() => parseReminders("1h,2h,3h,4h,5h,6h"));
});
