"""Fetch HLTV schedules for every followed team and hand them to the Cloudflare Worker.

Runs in GitHub Actions (see .github/workflows/poll.yml). It is needed because HLTV blocks
requests that don't look like a real browser, and a Cloudflare Worker can't fake that.

Env: WORKER_URL (e.g. https://cs2-match-notifier.you.workers.dev), INGEST_SECRET
"""
from __future__ import annotations

import os
import sys

from curl_cffi import requests

import hltv


def main() -> int:
    worker = os.environ["WORKER_URL"].rstrip("/")
    headers = {"Authorization": f"Bearer {os.environ['INGEST_SECRET']}"}

    r = requests.get(f"{worker}/api/teams", headers=headers, timeout=30)
    r.raise_for_status()
    info = r.json()
    team_ids: list[int] = info["team_ids"]
    print(f"Teams to check: {team_ids}")

    results = []
    for tid in team_ids:
        try:
            name, matches = hltv.get_matches(tid)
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
            ranking = hltv.fetch_ranking()
            print(f"Ranking: {len(ranking)} teams")
        except Exception as e:  # noqa: BLE001
            print(f"Ranking FAILED: {e}")

    r = requests.post(f"{worker}/api/ingest", headers=headers, timeout=60,
                      json={"teams": results, "ranking": ranking})
    r.raise_for_status()
    print("Worker:", r.text)

    hard_failures = [x for x in results if not x["ok"] and x["error"] != "not_found"]
    if results and len(hard_failures) == len(results):
        print("Every HLTV request failed - HLTV may be blocking GitHub's servers.")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
