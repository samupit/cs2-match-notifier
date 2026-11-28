"""Fetch a team's match schedule from HLTV's official per-team calendar feed.

HLTV publishes an iCalendar feed for every team at
https://www.hltv.org/team/<id>/ics  (upcoming + live matches, plus ~2 weeks of results).
Using the feed is far more stable than scraping HTML. HLTV sits behind Cloudflare,
so we use curl_cffi to send a browser-like TLS fingerprint (plain requests get 403).
"""
from __future__ import annotations

import re
import threading
import time
from dataclasses import dataclass, asdict
from datetime import datetime, timezone

from curl_cffi import requests

FEED_URL = "https://www.hltv.org/team/{team_id}/ics"


@dataclass
class Match:
    id: str              # HLTV match id, e.g. "2400588"
    start: int | None    # unix seconds (UTC); None if the time is not announced yet
    title: str           # "Natus Vincere vs PARIVISION (BO1)"
    event: str           # "PGL Major Singapore 2026 Stage 2"
    url: str

    def to_dict(self) -> dict:
        return asdict(self)


SEARCH_URL = "https://www.hltv.org/search"
MIN_FEED_INTERVAL = 2.0   # seconds between feed requests, to be polite to HLTV

_session = requests.Session(impersonate="chrome")          # feeds (background polling)
_session_lock = threading.Lock()
_search_session = requests.Session(impersonate="chrome")   # searches (must stay fast for autocomplete)
_search_lock = threading.Lock()
_feed_lock = threading.Lock()
_last_feed = 0.0


@dataclass
class Team:
    id: int
    name: str
    country: str


def search_teams(term: str, timeout: float = 5) -> list[Team]:
    """Search HLTV for teams by name, e.g. 'navi' -> [Team(4608, 'Natus Vincere', 'Europe'), ...]."""
    term = term.strip()
    if len(term) < 2:
        return []
    with _search_lock:
        resp = _search_session.get(SEARCH_URL, params={"term": term}, timeout=timeout)
    resp.raise_for_status()
    teams: list[Team] = []
    for block in resp.json():
        for t in block.get("teams", []):
            teams.append(Team(int(t["id"]), t["name"], t.get("countryName", "")))
    return teams


def fetch_feed(team_id: int, timeout: float = 30) -> str:
    global _last_feed
    with _feed_lock:                       # serialise + space out feed requests
        wait = _last_feed + MIN_FEED_INTERVAL - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        try:
            with _session_lock:
                resp = _session.get(FEED_URL.format(team_id=team_id), timeout=timeout)
        finally:
            _last_feed = time.monotonic()
    if resp.status_code == 404:
        raise LookupError(f"HLTV has no team with id {team_id}")
    resp.raise_for_status()
    if "BEGIN:VCALENDAR" not in resp.text:
        raise ValueError("HLTV did not return a calendar (possibly a Cloudflare challenge page)")
    return resp.text


def _unfold(text: str) -> list[str]:
    """RFC 5545: lines starting with a space/tab continue the previous line."""
    lines: list[str] = []
    for raw in text.replace("\r\n", "\n").split("\n"):
        if raw[:1] in (" ", "\t") and lines:
            lines[-1] += raw[1:]
        else:
            lines.append(raw)
    return lines


def _unescape(value: str) -> str:
    return (value.replace("\\n", "\n").replace("\\N", "\n")
                 .replace("\\,", ",").replace("\\;", ";").replace("\\\\", "\\"))


def _parse_dt(value: str) -> int | None:
    value = value.strip()
    if "T" not in value:          # date-only => exact time not announced
        return None
    fmt = "%Y%m%dT%H%M%SZ" if value.endswith("Z") else "%Y%m%dT%H%M%S"
    dt = datetime.strptime(value, fmt).replace(tzinfo=timezone.utc)
    return int(dt.timestamp())


def parse_feed(text: str) -> tuple[str | None, list[Match]]:
    """Return (calendar name, matches)."""
    cal_name = None
    matches: list[Match] = []
    current: dict[str, str] | None = None
    for line in _unfold(text):
        if line == "BEGIN:VEVENT":
            current = {}
            continue
        if line == "END:VEVENT":
            if current is not None:
                m = _to_match(current)
                if m:
                    matches.append(m)
            current = None
            continue
        if ":" not in line:
            continue
        key, value = line.split(":", 1)
        name = key.split(";", 1)[0].upper()
        if current is None:
            if name == "X-WR-CALNAME":
                cal_name = _unescape(value).replace(" — Matches", "").strip()
            continue
        current[name] = value
        if name == "DTSTART" and "VALUE=DATE" in key.upper() and "T" not in value:
            current["DTSTART"] = value  # date-only, handled by _parse_dt
    return cal_name, matches


def _to_match(ev: dict[str, str]) -> Match | None:
    uid = ev.get("UID", "")
    url = _unescape(ev.get("URL", "")).strip()
    mid = re.search(r"match-(\d+)", uid) or re.search(r"/matches/(\d+)", url)
    if not mid:
        return None
    summary = _unescape(ev.get("SUMMARY", "")).strip()
    desc = _unescape(ev.get("DESCRIPTION", "")).strip()
    event = desc.split("\n", 1)[0].strip() if desc else ""
    title = summary
    if event and summary.endswith(" - " + event):
        title = summary[: -len(" - " + event)]
    return Match(
        id=mid.group(1),
        start=_parse_dt(ev["DTSTART"]) if "DTSTART" in ev else None,
        title=title,
        event=event,
        url=url or f"https://www.hltv.org/matches/{mid.group(1)}/_",
    )


RANKING_URL = "https://www.hltv.org/ranking/teams"


def fetch_ranking(timeout: float = 30) -> list[dict]:
    """HLTV world ranking -> [{"id": 8297, "name": "FURIA", "rank": 1}, ...]."""
    from bs4 import BeautifulSoup
    with _session_lock:
        resp = _session.get(RANKING_URL, timeout=timeout)
    resp.raise_for_status()
    out = []
    for row in BeautifulSoup(resp.text, "html.parser").select(".ranked-team"):
        pos, name = row.select_one(".position"), row.select_one(".name")
        link = row.select_one('a[href^="/team/"]')
        m = re.match(r"/team/(\d+)/", link["href"]) if link else None
        if pos and name and m:
            out.append({"id": int(m.group(1)), "name": name.get_text(strip=True),
                        "rank": int(re.sub(r"\D", "", pos.get_text()) or 0)})
    return out


def get_matches(team_id: int) -> tuple[str | None, list[Match]]:
    return parse_feed(fetch_feed(team_id))


if __name__ == "__main__":
    import sys
    arg = sys.argv[1] if len(sys.argv) > 1 else "4608"
    if not arg.isdigit():                      # python hltv.py vitality
        for t in search_teams(arg):
            print(f"  {t.id:>6}  {t.name}  ({t.country})")
        sys.exit()
    tid = int(arg)
    name, ms = get_matches(tid)
    print(f"Team: {name}")
    for m in ms:
        when = datetime.fromtimestamp(m.start, timezone.utc).isoformat() if m.start else "TBA"
        print(f"  [{m.id}] {when}  {m.title}  |  {m.event}  |  {m.url}")
