"""Run with:  python -m unittest test_scheduler"""
import unittest

from hltv import Match, parse_feed
from scheduler import sync, due_reminders

H, D = 3600, 86400
OFFSETS = [2 * D, 3 * H, 0]
GRACE = 20 * 60
T0 = 1_800_000_000


def m(start, mid="1"):
    return Match(id=mid, start=start, title="Natus Vincere vs X (BO3)", event="Ev", url="u")


def kinds(notes):
    return [(n.kind, n.offset) for n in notes]


class SchedulerTests(unittest.TestCase):
    def test_full_lifecycle(self):
        st, start = {}, T0 + 5 * D
        self.assertEqual(sync(st, [m(start)], T0, OFFSETS), [])
        self.assertEqual(due_reminders(st, T0, OFFSETS, GRACE), [])
        self.assertEqual(kinds(due_reminders(st, start - 2 * D, OFFSETS, GRACE)), [("reminder", 2 * D)])
        self.assertEqual(due_reminders(st, start - 2 * D + 30, OFFSETS, GRACE), [])  # no duplicate
        self.assertEqual(kinds(due_reminders(st, start - 3 * H, OFFSETS, GRACE)), [("reminder", 3 * H)])
        self.assertEqual(kinds(due_reminders(st, start + 10, OFFSETS, GRACE)), [("start", 0)])
        self.assertEqual(due_reminders(st, start + 60, OFFSETS, GRACE), [])

    def test_discovered_late_gets_one_heads_up(self):
        st, start = {}, T0 + 1 * H
        sync(st, [m(start)], T0, OFFSETS)
        self.assertEqual(kinds(due_reminders(st, T0, OFFSETS, GRACE)), [("reminder", 3 * H)])

    def test_first_run_ignores_past_results(self):
        st = {}
        sync(st, [m(T0 - 5 * H)], T0, OFFSETS)
        self.assertEqual(due_reminders(st, T0, OFFSETS, GRACE), [])

    def test_time_change_postponed(self):
        st, start = {}, T0 + 2 * H
        sync(st, [m(start)], T0, OFFSETS)
        due_reminders(st, T0, OFFSETS, GRACE)               # 3h reminder sent
        new = start + 1 * D                                 # postponed by a day
        notes = sync(st, [m(new)], T0 + 60, OFFSETS)
        self.assertEqual([n.kind for n in notes], ["time_change"])
        self.assertEqual(notes[0].old_start, start)
        self.assertEqual(due_reminders(st, start + 5, OFFSETS, GRACE), [])  # old time: nothing
        self.assertEqual(kinds(due_reminders(st, new - 3 * H, OFFSETS, GRACE)), [("reminder", 3 * H)])
        self.assertEqual(kinds(due_reminders(st, new, OFFSETS, GRACE)), [("start", 0)])

    def test_time_change_earlier_and_small_jitter(self):
        st, start = {}, T0 + 3 * D
        sync(st, [m(start)], T0, OFFSETS)
        self.assertEqual(sync(st, [m(start + 30)], T0, OFFSETS), [])      # <1 min: ignored
        notes = sync(st, [m(T0 + 2 * H)], T0, OFFSETS)                    # moved way earlier
        self.assertEqual([n.kind for n in notes], ["time_change"])
        self.assertEqual(due_reminders(st, T0, OFFSETS, GRACE), [])       # change msg covers it
        self.assertEqual(kinds(due_reminders(st, T0 + 2 * H, OFFSETS, GRACE)), [("start", 0)])

    def test_tba_then_announced(self):
        st = {}
        sync(st, [m(None)], T0, OFFSETS)
        self.assertEqual(due_reminders(st, T0, OFFSETS, GRACE), [])
        notes = sync(st, [m(T0 + 4 * D)], T0, OFFSETS)
        self.assertEqual([n.kind for n in notes], ["time_change"])

    def test_offline_bot_sends_only_latest_and_skips_stale_start(self):
        st, start = {}, T0 + 5 * D
        sync(st, [m(start)], T0, OFFSETS)
        self.assertEqual(kinds(due_reminders(st, start - 1 * H, OFFSETS, GRACE)), [("reminder", 3 * H)])
        st2 = {}
        sync(st2, [m(start)], T0, OFFSETS)
        self.assertEqual(due_reminders(st2, start + 1 * H, OFFSETS, GRACE), [])

    def test_removed_after_three_missing_polls(self):
        st = {}
        sync(st, [m(T0 + 3 * D)], T0, OFFSETS)
        self.assertEqual(sync(st, [], T0, OFFSETS), [])
        self.assertEqual(sync(st, [], T0, OFFSETS), [])
        self.assertEqual([n.kind for n in sync(st, [], T0, OFFSETS)], ["removed"])
        self.assertEqual(st["matches"], {})


class FeedTests(unittest.TestCase):
    def test_parse(self):
        feed = ("BEGIN:VCALENDAR\r\nX-WR-CALNAME:Natus Vincere — Matches\r\nBEGIN:VEVENT\r\n"
                "UID:match-2400588@hltv.org\r\nDTSTART:20261128T072500Z\r\n"
                "SUMMARY:Natus Vincere vs PARIVISION (BO1) - PGL Major Singapore 2026 Stage \r\n 2\r\n"
                "DESCRIPTION:PGL Major Singapore 2026 Stage 2\\nhttps://www.hltv.org/matches/\r\n 2400588/x\r\n"
                "URL:https://www.hltv.org/matches/2400588/x\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n")
        name, ms = parse_feed(feed)
        self.assertEqual(name, "Natus Vincere")
        self.assertEqual(len(ms), 1)
        self.assertEqual(ms[0].id, "2400588")
        self.assertEqual(ms[0].title, "Natus Vincere vs PARIVISION (BO1)")
        self.assertEqual(ms[0].event, "PGL Major Singapore 2026 Stage 2")
        self.assertEqual(ms[0].start, 1795850700)


if __name__ == "__main__":
    unittest.main()
