// Pure notification logic: no Discord, no network, no database.
//
// A server's state: { matches: { "<matchId>": { id, start, title, event, url, teams: [teamId],
//                                               sent: [offsets already notified], missing } } }
// `offsets` are seconds before the start, e.g. [172800, 10800, 0] (0 = "match is starting").

export const TIME_CHANGE_THRESHOLD = 60;        // ignore start-time jitter below 1 minute
export const MISSING_POLLS_BEFORE_REMOVED = 3;  // must vanish from 3 HLTV checks in a row
export const FORGET_AFTER = 2 * 86400;          // drop matches that started over 2 days ago

const dueOffsets = (start, now, offsets) => offsets.filter((o) => now >= start - o);
const sortDesc = (arr) => [...new Set(arr)].sort((a, b) => b - a);

/** Merge a fresh HLTV fetch into state. Returns time_change / removed notifications. */
export function sync(state, fetched, now, offsets) {
  const out = [];
  const stored = (state.matches ??= {});
  const seen = new Set();

  for (const m of fetched) {
    seen.add(m.id);
    const cur = stored[m.id];
    if (!cur) {
      // New match. Mark reminders whose time already passed as sent (so the first run doesn't
      // spam about old results), except the latest one if the match hasn't started yet,
      // so a match announced late still gets one heads-up.
      let sent = [];
      if (m.start != null) {
        sent = dueOffsets(m.start, now, offsets);
        if (m.start > now && sent.length) sent.splice(sent.indexOf(Math.min(...sent)), 1);
      }
      stored[m.id] = { ...m, sent: sortDesc(sent), missing: 0 };
      continue;
    }

    Object.assign(cur, { title: m.title, event: m.event, url: m.url, teams: m.teams, missing: 0 });
    const old = cur.start;
    const jitter = old != null && m.start != null && Math.abs(m.start - old) < TIME_CHANGE_THRESHOLD;
    if (m.start !== old && !jitter) {
      cur.start = m.start;
      const alreadyStarted = old != null && old <= now && cur.sent.includes(0);
      if (!alreadyStarted) {
        out.push({ kind: "time_change", match: { ...cur }, oldStart: old });
        // The change message covers whatever is already due under the new time;
        // future reminders fire again at their new times.
        let sent = m.start != null ? dueOffsets(m.start, now, offsets) : [];
        if (m.start != null && m.start > now) sent = sent.filter((o) => o !== 0);
        cur.sent = sortDesc(sent);
      }
    }
  }

  for (const [id, cur] of Object.entries(stored)) {
    if (cur.start != null && now - cur.start > FORGET_AFTER) {
      delete stored[id];
      continue;
    }
    if (seen.has(id)) continue;
    cur.missing = (cur.missing ?? 0) + 1;
    if (cur.missing >= MISSING_POLLS_BEFORE_REMOVED) {
      if (cur.start == null || cur.start > now) out.push({ kind: "removed", match: { ...cur } });
      delete stored[id];
    }
  }
  return out;
}

/**
 * Reminders that should be sent now; marks them as sent. If several are due at once
 * (e.g. after an outage) only the latest is sent, and "starting" is skipped when more
 * than `startGrace` seconds late.
 */
export function dueReminders(state, now, offsets, startGrace = 20 * 60) {
  const out = [];
  for (const cur of Object.values(state.matches ?? {})) {
    if (cur.start == null) continue;
    const sent = new Set(cur.sent ?? []);
    const due = dueOffsets(cur.start, now, offsets).filter((o) => !sent.has(o));
    if (!due.length) continue;
    cur.sent = sortDesc([...sent, ...due]);
    const latest = Math.min(...due);
    if (latest === 0) {
      if (now - cur.start <= startGrace) out.push({ kind: "start", match: { ...cur }, offset: 0 });
    } else if (cur.start > now) {
      out.push({ kind: "reminder", match: { ...cur }, offset: latest });
    }
  }
  return out;
}

/** After the reminder settings change: don't fire reminders that are already overdue. */
export function markOverdueAsSent(state, now, offsets) {
  for (const cur of Object.values(state.matches ?? {})) {
    if (cur.start == null) continue;
    let due = dueOffsets(cur.start, now, offsets);
    if (cur.start > now) due = due.filter((o) => o !== 0);
    cur.sent = sortDesc([...(cur.sent ?? []), ...due]);
  }
}

/** Remove matches that only belonged to teams the server no longer follows. */
export function forgetTeam(state, teamId) {
  for (const [id, cur] of Object.entries(state.matches ?? {})) {
    cur.teams = (cur.teams ?? []).filter((t) => t !== teamId);
    if (!cur.teams.length) delete state.matches[id];
  }
}

export function upcoming(state, now) {
  return Object.values(state.matches ?? {})
    .filter((m) => m.start == null || m.start > now - 3 * 3600)
    .sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity));
}

// ---- settings helpers
const UNITS = { d: 86400, h: 3600, m: 60 };

export function parseDuration(s) {
  const parts = [...String(s).toLowerCase().matchAll(/(\d+)\s*([dhm])/g)];
  const rest = String(s).toLowerCase().replace(/(\d+)\s*([dhm])/g, "").trim();
  if (!parts.length || rest) throw new Error(`"${s}" is not a valid time. Use e.g. 2d, 3h, 30m or 1d12h.`);
  return parts.reduce((t, [, n, u]) => t + Number(n) * UNITS[u], 0);
}

/** "2d,3h" -> [172800, 10800] (validated). */
export function parseReminders(text) {
  const offsets = sortDesc(String(text).split(/[,\s]+/).filter(Boolean).map(parseDuration));
  if (!offsets.length) throw new Error("Give at least one reminder time, e.g. `2d,3h`.");
  if (offsets.length > 5) throw new Error("At most 5 reminder times.");
  for (const o of offsets) {
    if (o < 5 * 60 || o > 14 * 86400) throw new Error("Each reminder must be between 5m and 14d.");
  }
  return offsets;
}

export function offsetsFor(guild) {
  const offs = parseReminders(guild.reminders || "2d,3h");
  return guild.notify_start ? [...offs, 0] : offs;
}

export function human(seconds) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const parts = [];
  if (d) parts.push(`${d} day${d === 1 ? "" : "s"}`);
  if (h) parts.push(`${h} hour${h === 1 ? "" : "s"}`);
  if (m && !d) parts.push(`${m} min`);
  return parts.join(" ") || "moments";
}
