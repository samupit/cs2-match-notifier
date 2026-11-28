import { test } from "node:test";
import assert from "node:assert/strict";
import { pollHealth } from "../src/health.js";

const T0 = 1_800_000_000, MIN = 60;

/** Simulate a run every 10 minutes; returns the runs (minutes from start) that alert. */
function simulate(failing, minutes) {
  let st = { failSince: 0, lastAlert: 0 };
  const alerts = [];
  for (let m = 0; m <= minutes; m += 10) {
    const r = pollHealth(st, failing(m), T0 + m * MIN);
    if (r.alert) alerts.push(m);
    st = r;
  }
  return alerts;
}

test("a single failed run never alerts", () => {
  assert.deepEqual(simulate((m) => m === 30, 300), []);
});

test("failures shorter than an hour don't alert", () => {
  assert.deepEqual(simulate((m) => m >= 10 && m <= 60, 300), []);
});

test("first alert after 1 hour of failing, then every 6 hours", () => {
  assert.deepEqual(simulate(() => true, 13 * 60), [60, 60 + 360, 60 + 720]);
});

test("recovery resets: a new outage waits a full hour again", () => {
  // failing 0-90, ok at 100, failing again from 110
  assert.deepEqual(simulate((m) => m !== 100, 200), [60, 170]);
});
