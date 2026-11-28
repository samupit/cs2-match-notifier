"""Fetch HLTV schedules for every followed team and hand them to the Cloudflare Worker.

Runs in GitHub Actions (see .github/workflows/poll.yml). It is needed because HLTV blocks
requests that don't look like a real browser, and a Cloudflare Worker can't fake that.

One-off HLTV hiccups are retried and then ignored: the run only FAILS (which makes GitHub
send you an email) when the Worker reports that HLTV has been failing for about an hour,
and after that at most every 6 hours while it keeps failing.

Env: WORKER_URL (e.g. https://cs2-match-notifier.you.workers.dev), INGEST_SECRET
"""
from __future__ import annotations

import os
import sys
import time
from typing import Callable, TypeVar

from curl_cffi import requests

import hltv

T = TypeVar("T")
RETRY_DELAYS = (5, 15)   # seconds to wait before the 2nd and 3rd attempt


def with_retries(what: str, fn: Callable[[], T], delays: tuple[int, ...] = RETRY_DELAYS) -> T:
    """Call fn(); on failure retry after each delay. LookupError (team not found) isn't retried."""
    for attempt in range(len(delays) + 1):
        try:
            return fn()
        except LookupError:
            raise
        except Exception as e:  # noqa: BLE001
            if attempt == len(delays):
                raise
            print(f"    {what}: attempt {attempt + 1} failed ({str(e)[:120]}), retrying in {delays[attempt]}s")
            time.sleep(delays[attempt])
    raise AssertionError("unreachable")


def main() -> int:
    worker = os.environ["WORKER_URL"].rstrip("/")
    headers = {"Authorization": f"Bearer {os.environ['INGEST_SECRET']}"}

    def worker_call(method: str, path: str, **kw):
        r = requests.request(method, f"{worker}{path}", headers=headers, timeout=60, **kw)
        r.raise_for_status()
        return r.json()

    info = with_retries("Worker /api/teams", lambda: worker_call("GET", "/api/teams"))
    team_ids: list[int] = info["team_ids"]
    print(f"Teams to check: {team_ids}")

    results = []
    for tid in team_ids:
        try:
            name, matches = with_retries(f"team {tid}", lambda: hltv.get_matches(tid))
            results.append({"id": tid, "ok": True, "name": name,
                            "matches": [m.to_dict() for m in matches]})
            print(f"  {tid} {name}: {len(matches)} matches")
        except LookupError:
            results.append({"id": tid, "ok": False, "error": "not_found"})
            print(f"  {tid}: not found on HLTV")
        except Exception as e:  # noqa: BLE001 - report and carry on with the other teams
            results.append({"id": tid, "ok": False, "error": str(e)[:200]})
            print(f"  {tid}: FAILED {e}")

    ranking = None
    if info.get("ranking_stale"):
        try:
            ranking = with_retries("ranking", hltv.fetch_ranking)
            print(f"Ranking: {len(ranking)} teams")
        except Exception as e:  # noqa: BLE001 - the ranking is retried on the next run
            print(f"Ranking FAILED: {e}")

    resp = with_retries("Worker /api/ingest", lambda: worker_call(
        "POST", "/api/ingest", json={"teams": results, "ranking": ranking}))
    print("Worker:", resp)

    if resp.get("alert"):
        since = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(resp["failing_since"]))
        print(f"::error::HLTV requests have been failing since {since}. "
              "HLTV may be blocking GitHub's servers - see the README's Troubleshooting section.")
        return 1
    if resp.get("failing_since"):
        print("::warning::All HLTV requests failed this run. This is usually temporary; "
              "the run will only fail (and email you) if it lasts about an hour.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
