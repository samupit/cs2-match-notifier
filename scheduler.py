"""Pure notification logic: no Discord, no network. Easy to test.

State format (saved as JSON):
    {"matches": {"<id>": {"id", "start", "title", "event", "url",
                          "sent": [offsets already notified], "missing": int,
                          "change_notified": bool}}}

`offsets` are seconds before the start time, e.g. [172800, 10800, 0]
(2 days, 3 hours, and 0 = "match is starting now").
"""
from __future__ import annotations

from dataclasses import dataclass, field

from hltv import Match

TIME_CHANGE_THRESHOLD = 60          # ignore start-time jitter below 1 minute
MISSING_POLLS_BEFORE_REMOVED = 3    # a match must vanish from 3 polls in a row
FORGET_AFTER = 2 * 86400            # drop matches that started >2 days ago


@dataclass
class Notification:
    kind: str                 # "reminder" | "start" | "time_change" | "removed"
    match: dict
    offset: int | None = None
    old_start: int | None = None
    extra: dict = field(default_factory=dict)


def _due_offsets(start: int, now: int, offsets: list[int]) -> set[int]:
    return {o for o in offsets if now >= start - o}


def sync(state: dict, fetched: list[Match], now: int, offsets: list[int]) -> list[Notification]:
    """Merge a fresh HLTV fetch into state. Returns time-change / removed notifications."""
    out: list[Notification] = []
    stored = state.setdefault("matches", {})
    seen = set()

    for m in fetched:
        seen.add(m.id)
        cur = stored.get(m.id)
        if cur is None:
            rec = m.to_dict()
            rec["missing"] = 0
            # Don't spam about matches already in the past (e.g. on first run the feed
            # includes recent results): mark every reminder whose time has passed as sent,
            # except the most recent one if the match hasn't started yet, so a freshly
            # discovered match still gets one heads-up.
            if m.start is None:
                rec["sent"] = []
            else:
                due = _due_offsets(m.start, now, offsets)
                if m.start > now and due:
                    due.discard(min(due))   # let the latest due reminder fire
                rec["sent"] = sorted(due)
            stored[m.id] = rec
            continue

        cur["missing"] = 0
        cur["title"], cur["event"], cur["url"] = m.title, m.event, m.url
        old = cur.get("start")
        if m.start != old and not (
            old is not None and m.start is not None and abs(m.start - old) < TIME_CHANGE_THRESHOLD
        ):
            cur["start"] = m.start
            already_started = old is not None and old <= now and 0 in cur.get("sent", [])
            if not already_started:
                out.append(Notification("time_change", dict(cur), old_start=old))
                # The change message covers anything that is already due under the new
                # time; future reminders will fire again at the new times.
                cur["sent"] = sorted(_due_offsets(m.start, now, offsets)) if m.start else []
                if m.start is not None and m.start > now and 0 in cur["sent"]:
                    cur["sent"].remove(0)

    for mid, cur in list(stored.items()):
        start = cur.get("start")
        if start is not None and now - start > FORGET_AFTER:
            del stored[mid]
            continue
        if mid in seen:
            continue
        cur["missing"] = cur.get("missing", 0) + 1
        if cur["missing"] >= MISSING_POLLS_BEFORE_REMOVED:
            if start is None or start > now:
                out.append(Notification("removed", dict(cur)))
            del stored[mid]
    return out


def due_reminders(state: dict, now: int, offsets: list[int], start_grace: int) -> list[Notification]:
    """Reminders that should be sent right now. Marks them as sent in state.

    If several are due at once (e.g. the bot was offline), only the latest one is sent.
    The "starting now" message is skipped if we are more than `start_grace` seconds late.
    """
    out: list[Notification] = []
    for cur in state.get("matches", {}).values():
        start = cur.get("start")
        if start is None:
            continue
        sent = set(cur.get("sent", []))
        due = _due_offsets(start, now, offsets) - sent
        if not due:
            continue
        cur["sent"] = sorted(sent | due)
        latest = min(due)
        if latest == 0:
            if now - start <= start_grace:
                out.append(Notification("start", dict(cur), offset=0))
        elif start > now:
            out.append(Notification("reminder", dict(cur), offset=latest))
    return out


def upcoming(state: dict, now: int) -> list[dict]:
    ms = [m for m in state.get("matches", {}).values()
          if m.get("start") is None or m["start"] > now - 3 * 3600]
    return sorted(ms, key=lambda m: (m.get("start") is None, m.get("start") or 0))
