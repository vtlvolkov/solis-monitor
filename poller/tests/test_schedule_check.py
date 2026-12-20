import json
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from outages import OutageStore, OutageWatcher
from schedule_check import ScheduleHistory, compare, events_flux, outage_events, planned_intervals

KYIV = ZoneInfo("Europe/Kyiv")


def at(day, h, m=0):
    return datetime(2026, 12, day, h, m, tzinfo=KYIV)


def day(d, slots, status="ScheduleApplies"):
    return {"date": f"2026-12-{d:02d}T00:00:00+02:00", "status": status,
            "slots": [{"start": a * 60, "end": b * 60, "type": t} for a, b, t in slots]}


def test_history_keeps_the_day_as_it_stood_when_it_began(tmp_path):
    h = ScheduleHistory(str(tmp_path))
    # the evening before: tomorrow published, then changed; the last copy before midnight stands
    h.record("yasno-kyiv", "3.1", [day(10, [(8, 12, "Definite")]), day(11, [(14, 18, "Definite")])], at(10, 20))
    h.record("yasno-kyiv", "3.1", [day(10, [(8, 12, "Definite")]), day(11, [(15, 19, "Definite")])], at(10, 23))
    # during the day it changes again: kept as before
    h.record("yasno-kyiv", "3.1", [day(11, [(16, 20, "Definite")]), day(12, [], "WaitingForSchedule")], at(11, 9))
    days = h.days("yasno-kyiv", "3.1")
    assert days["2026-12-11"]["slots"] == [{"start": 900, "end": 1140, "type": "Definite"}] and days["2026-12-11"]["final"]
    assert "2026-12-12" not in days                                 # nothing published yet
    # published only after its midnight: the first copy seen that day
    h.record("yasno-kyiv", "3.1", [day(12, [(10, 12, "Definite")])], at(12, 7))
    h.record("yasno-kyiv", "3.1", [day(12, [(10, 14, "Definite")])], at(12, 8))
    assert ScheduleHistory(str(tmp_path)).days("yasno-kyiv", "3.1")["2026-12-12"]["slots"][0]["end"] == 720   # saved to disk
    assert h.days("yasno-kyiv", "20.1") == {}                       # another group's history says nothing
    h.record("yasno-kyiv", "20.1", [day(12, [])], at(12, 9))
    assert list(h.days("yasno-kyiv", "20.1")) == ["2026-12-12"] and h.days("yasno-kyiv", "3.1") == {}


def test_history_forgets_old_days(tmp_path):
    h = ScheduleHistory(str(tmp_path))
    h.data = {"source": "s", "group": "1.1", "days": {"2026-08-01": {"status": "ScheduleApplies", "slots": [], "final": True}}}
    h.record("s", "1.1", [day(12, [])], at(12, 9))
    assert list(h.days("s", "1.1")) == ["2026-12-12"]


def test_planned_slots_merge_across_midnight():
    days = {"2026-12-10": {"status": "ScheduleApplies", "slots": [{"start": 1320, "end": 1440, "type": "Definite"}]},
            "2026-12-11": {"status": "ScheduleApplies", "slots": [{"start": 0, "end": 120, "type": "Definite"},
                                                                    {"start": 600, "end": 660, "type": "Possible"}]}}
    assert planned_intervals(days, "Europe/Kyiv") == [(at(10, 22), at(11, 2))]
    assert planned_intervals(days, "Europe/Kyiv", kinds=("Possible",)) == [(at(11, 10), at(11, 11))]


def test_outage_events_pair_starts_and_ends():
    rows = [{"time": at(1, 1), "state": "end"}, {"time": at(1, 8), "state": "start"}, {"time": at(1, 8, 5), "state": "start"},
            {"time": at(1, 12), "state": "end"}, {"time": at(1, 20), "state": "start"}]
    assert outage_events(rows) == [(at(1, 8), at(1, 12)), (at(1, 20), None)]


def kept(*days):
    return {f"2026-12-{d:02d}": {"status": "ScheduleApplies", "final": True,
                                 "slots": [{"start": a * 60, "end": b * 60, "type": t} for a, b, t in slots]} for d, slots in days}


def test_compare_counts_held_missed_unplanned_and_the_usual_lateness():
    days = kept((14, [(8, 12, "Definite"), (18, 22, "Definite")]),
                (15, [(8, 12, "Definite"), (16, 17, "Possible")]),
                (16, [(10, 14, "Definite")]))
    outages = [(at(14, 8, 10), at(14, 12, 30)),         # held: 10 min late, back 30 min late
               (at(14, 18, 50), at(14, 22, 20)),        # 50 min late: not held, still matched
               (at(15, 7, 55), at(15, 12, 10)),         # held, 5 min early
               (at(15, 16, 15), at(15, 16, 45)),        # inside a possible slot: not unplanned
               (at(15, 20), at(15, 21, 30)),            # unplanned, 1.5 h
               (at(13, 5), at(13, 6)),                  # a day without a kept schedule: ignored
               (at(16, 15), None)]                      # ongoing, unplanned; 10–14 was missed
    r = compare(days, outages, at(16, 16), "Europe/Kyiv")
    assert (r["planned"], r["held"], r["missed"], r["unplanned"]) == (4, 2, 1, 2)
    assert r["unplanned_s"] == 5400 + 3600 and r["since"] == "2026-12-14" and r["days_counted"] == 3
    assert r["start_delay_min"] == 10 and r["overrun_min"] == 20 and r["matched"] == 3
    assert r["verdict_extra_min"] is None                            # fewer than 5 finished matches
    assert [d["date"] for d in r["days"]] == ["2026-12-16", "2026-12-15", "2026-12-14"]
    assert r["days"][0] == {"date": "2026-12-16", "planned": [{"start": 600, "end": 840}], "actual": [{"start": 900, "end": 960}]}


def test_compare_allows_for_the_overrun_after_enough_matches():
    days = kept(*[(d, [(10, 12, "Definite")]) for d in range(10, 17)])
    outages = [(at(d, 10, 5), at(d, 12, 25 + d)) for d in range(10, 17)]
    r = compare(days, outages, at(17, 9), "Europe/Kyiv")
    assert r["held"] == 7 and r["overrun_min"] == 38 and r["verdict_extra_min"] == 38
    future = compare(kept((17, [(10, 12, "Definite")])), [], at(17, 9), "Europe/Kyiv")
    assert future["planned"] == 0 and future["missed"] == 0                  # not over yet: not counted
    assert compare({}, outages, at(17, 9), "Europe/Kyiv")["since"] is None


def test_the_events_query_reads_outage_states_only():
    q = events_flux("solis")
    assert 'r.kind == "outage"' in q and 'r._field == "state"' in q and "-92d" in q


class FakeYasno:
    def __init__(self, answer):
        self.answer = answer

    def planned(self, source):
        return json.loads(json.dumps(self.answer))


def test_the_watcher_records_history_and_the_verdict_counts_the_overrun(tmp_path):
    st = OutageStore(str(tmp_path))
    st.set_config("yasno-kyiv", "3.1", {})
    now = at(17, 9)
    answer = {"3.1": {"today": {"date": "2026-12-17T00:00:00+02:00", "status": "ScheduleApplies",
                                "slots": [{"start": 600, "end": 720, "type": "Definite"}]}}}
    w = OutageWatcher(st, FakeYasno(answer), "Europe/Kyiv", clock=lambda: now.timestamp(),
                      state=lambda: (60, 0, 500), battery=lambda: (5, 20, 100), profile=lambda: {h: 500 for h in range(24)},
                      events=lambda: [(at(d, 10, 5), at(d, 12, 40)) for d in range(10, 17)])
    w.history.data = {"source": "yasno-kyiv", "group": "3.1", "days": kept(*[(d, [(10, 12, "Definite")]) for d in range(10, 17)])}
    assert w.refresh()
    assert "2026-12-17" in w.history.days("yasno-kyiv", "3.1") and (tmp_path / "outage-history.json").exists()
    c = w.check()
    assert c["configured"] and c["verdict_extra_min"] == 40 and c["held"] == 7
    v = w.payload()["battery"]
    assert v["overrun_min"] == 40
    # 2 kWh above the floor at 500 W lasts 4 h: the 2 h outage plus 40 min is still covered
    assert v["enough"] and v["lasts_s"] >= (2 * 60 + 40) * 60
    st.set_config(None, None, {})
    assert w.check() == {"configured": False}


def test_the_short_warning_says_it_counts_the_late_return(tmp_path):
    st = OutageStore(str(tmp_path))
    st.set_config("yasno-kyiv", "3.1", {})
    now, sent = at(17, 9), []
    answer = {"3.1": {"today": {"date": "2026-12-17T00:00:00+02:00", "status": "ScheduleApplies",
                                "slots": [{"start": 600, "end": 720, "type": "Definite"}]}}}
    w = OutageWatcher(st, FakeYasno(answer), "Europe/Kyiv", clock=lambda: now.timestamp(), send=sent.append,
                      state=lambda: (24, 0, 500), battery=lambda: (5, 20, 100), profile=lambda: {h: 500 for h in range(24)},
                      events=lambda: [(at(d, 10), at(d, 12, 30)) for d in range(10, 17)])
    w.history.data = {"source": "yasno-kyiv", "group": "3.1", "days": kept(*[(d, [(10, 12, "Definite")]) for d in range(10, 17)])}
    w.refresh()
    w.check_alerts()
    assert any("counting the usual 30 min late return" in s for s in sent)
    assert timedelta(minutes=30) == timedelta(minutes=w.check()["verdict_extra_min"])
