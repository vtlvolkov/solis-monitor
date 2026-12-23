import asyncio
import json
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from app import report
from app.config import Settings
from app.context import Context
from app.main import create_app
from app.routes.report import WeeklyReport

TZ = "Europe/Kyiv"
Z = ZoneInfo(TZ)
AUTH = ("me", "pw")
MON = date(2026, 12, 14)                       # the week reported on Monday 21 December
ON = {"enabled": True, "hour": 9, "sent_for": None}


def kyiv(d, h=0, mi=0, mo=12):
    return datetime(2026, mo, d, h, mi, tzinfo=Z)


# ---------------------------------------------------------------- when
def test_due_on_monday_from_its_hour_until_wednesday():
    assert report.due(ON, kyiv(21, 8, 59)) is None
    assert report.due(ON, kyiv(21, 9)) == MON
    assert report.due(ON, kyiv(23, 8, 59)) == MON            # the server was off on Monday
    assert report.due(ON, kyiv(23, 9)) is None
    assert report.due({**ON, "enabled": False}, kyiv(21, 9)) is None
    assert report.due({**ON, "sent_for": "2026-12-14"}, kyiv(21, 9)) is None
    assert report.due({**ON, "sent_for": "2026-12-07"}, kyiv(21, 9)) == MON


def test_next_at():
    assert report.next_at({**ON, "enabled": False}, kyiv(21, 8)) is None
    assert report.next_at(ON, kyiv(21, 8)) == kyiv(21, 9)
    assert report.next_at(ON, kyiv(21, 9, 5)) == kyiv(21, 9)                    # due, being tried
    assert report.next_at({**ON, "sent_for": "2026-12-14"}, kyiv(21, 9, 5)) == kyiv(28, 9)
    assert report.next_at(ON, kyiv(25, 12)) == kyiv(28, 9)


def test_the_store_keeps_settings_and_turning_it_on_late_waits_for_next_monday(tmp_path):
    path = str(tmp_path / "r.json")
    st = report.ReportStore(path)
    assert st.get() == {"enabled": False, "hour": 9, "sent_for": None}
    st.set({"enabled": True, "hour": 10}, kyiv(21, 12))
    assert report.due(st.get(), kyiv(21, 12)) is None and report.due(st.get(), kyiv(28, 10)) == date(2026, 12, 21)
    st.sent(date(2026, 12, 21))
    assert report.ReportStore(path).get() == {"enabled": True, "hour": 10, "sent_for": "2026-12-21"}
    early = report.ReportStore(None)
    early.set({"enabled": True, "hour": 9}, kyiv(21, 8))     # before the hour: today's still goes out
    assert report.due(early.get(), kyiv(21, 9)) == MON
    for bad in ({"enabled": 1, "hour": 9}, {"enabled": True, "hour": 24}, {"enabled": True, "hour": True}, {"enabled": True}, []):
        with pytest.raises(report.ReportError):
            st.set(bad, kyiv(21, 12))
    (tmp_path / "r.json").write_text("[1]")
    assert report.ReportStore(path).get()["enabled"] is False


# ---------------------------------------------------------------- the numbers and the text
def test_outages_are_cut_at_the_ends_of_the_week():
    def o(a, b, soc):
        return {"start": a.isoformat(), "end": b.isoformat() if b else None, "soc_end": soc}
    outages = [o(kyiv(13, 23), kyiv(14, 1), 80), o(kyiv(16, 10), kyiv(16, 13), 39), o(kyiv(20, 22), kyiv(21, 2), 10),
               o(kyiv(22, 1), None, None), {"start": None, "end": kyiv(15, 1).isoformat(), "soc_end": 5}]
    r = report.outage_sums(outages, kyiv(14), kyiv(21), kyiv(22, 5))
    assert r == {"count": 3, "seconds": 6 * 3600, "longest_s": 3 * 3600, "lowest_soc": 39}


def week(**kw):
    return {"first": MON, "days": 7, "pv": 12.34, "load": 85.0, "import": 120.4, "export": 0.0, "cost": 310.0, "saved": 45.2,
            "outages": {"count": 6, "seconds": 83400, "longest_s": 22440, "lowest_soc": 38.6},
            "schedule": {"days": 7, "held": 3, "late": 1, "missed": 2, "unplanned": 1}, **kw}


def test_the_text_compares_with_the_week_before():
    before = week(first=date(2026, 12, 7), pv=10.0, load=100.0, cost=310.0, saved=40.0, **{"import": 100.0},
                  outages={"count": 4, "seconds": 54000, "longest_s": 1, "lowest_soc": None})
    assert report.text(week(), before, "UAH").split("\n") == [
        "📊 Week 14–20 Dec, compared with the week before",
        "⚡ 6 outages, 23 h 10 min without grid (longest 6 h 14 min, battery down to 39%); the week before 4, 15 h",
        "📅 6 planned: 3 on time, 1 late, 2 did not come; 1 unplanned",
        "☀️ Solar 12.3 kWh (+23%)",
        "🏠 Used 85.0 kWh (−15%)",
        "🔌 From the grid 120 kWh (+20%), 310 UAH (0%)",
        "🌙 Night charging saved 45 UAH; the week before 40"]


def test_the_text_leaves_out_what_the_site_does_not_have():
    none = {"count": 0, "seconds": 0, "longest_s": 0, "lowest_soc": None}
    w = week(pv=0.0, cost=None, saved=None, schedule=None, outages=none, days=5)
    b = week(pv=None, days=0, outages=none)
    assert report.text(w, b, "UAH").split("\n") == [
        "📊 Week 14–20 Dec", "⚡ No outages", "🏠 Used 85.0 kWh", "🔌 From the grid 120 kWh", "ℹ️ Readings on 5 of 7 days."]
    assert report.text(week(days=0), b, "UAH").endswith("No readings were stored that week.")
    assert report._range(date(2026, 12, 28)) == "28 Dec – 3 Jan"


# ---------------------------------------------------------------- reading, sending, retrying
class Repo:
    """2 kWh a day in the first week and 3 in the second, all counters alike: 1/3 of it by 06:45, the rest in the day zone."""
    fail = False

    def window_max(self, fields, start, every, stop=None):
        if self.fail:
            raise ConnectionError("refused")
        rows = []
        for i in range(-31, 14):
            d = kyiv(7) + timedelta(days=i)
            total = 3.0 if i >= 7 else 2.0
            for h, mi, v in ((0, 0, 0.0), (6, 45, total / 3), (12, 0, total), (23, 30, total)):
                t = d.replace(hour=h, minute=mi)
                if start <= t < stop:
                    rows += [(t, f, v) for f in fields]
        return rows

    def events(self, days):
        return [{"time": kyiv(16, 10), "kind": "outage", "key": "grid", "state": "start", "soc": 90},
                {"time": kyiv(16, 13), "kind": "outage", "key": "grid", "state": "end", "soc": 60}]


class Control:
    def __init__(self):
        self.sent, self.status = [], 200

    def outage_check(self, days=None, date=None):
        assert days == 30
        return 200, {"configured": True, "per_day": [{"date": "2026-12-16", "held": 1, "late": 0, "missed": 1, "unplanned": 0},
                                                     {"date": "2026-12-21", "held": 9, "late": 9, "missed": 9, "unplanned": 9}]}

    def system_health(self):
        return 200, {"telegram": {"enabled": True}}

    def send_report(self, text):
        self.sent.append(text)
        return (200, {"sent": True}) if self.status == 200 else (self.status, {"detail": "Telegram is not set up."})


def settings(**kw):
    return Settings(static_dir="/nonexistent", basic_auth="me:pw", auth_file="", auth_settings_only=True, tz=TZ, report_file="", tariff_file="",
                    layout_file="", **{"tariff_day": 4.0, "tariff_night": 2.0, "tariff_night_start": "23:00", "tariff_night_end": "07:00", **kw})


def weekly(now, ctl=None, repo=None, **kw):
    clock = {"now": now}
    w = WeeklyReport(Context(settings(**kw), repo or Repo(), ctl or Control(), lambda: clock["now"]))
    return w, clock


def test_the_message_is_built_from_the_same_sums_as_the_cards():
    w, _ = weekly(kyiv(21, 9))
    lines = asyncio.run(w.build(MON)).split("\n")
    assert lines[1] == "⚡ 1 outage, 3 h without grid (longest 3 h, battery down to 60%); none the week before"
    assert lines[2] == "📅 2 planned: 1 on time, 1 did not come (a schedule applied on 1 of 7 days)"
    assert lines[3] == "☀️ Solar 21.0 kWh (+50%)"
    # 7 days of 1 kWh at 2 and 2 kWh at 4 = 70, against 46.67
    assert lines[5] == "🔌 From the grid 21.0 kWh (+50%), 70 UAH (+50%)"
    # each cycle: 1 kWh charged at night and used in the day zone: 4 − 2 = 2 a day at an efficiency of 1
    assert lines[7] == "🌙 Night charging saved 14 UAH; the week before 9"
    single, _ = weekly(kyiv(21, 9), tariff_night=None)
    assert "Night" not in asyncio.run(single.build(MON))
    free, _ = weekly(kyiv(21, 9), tariff_day=None)
    assert "UAH" not in asyncio.run(free.build(MON))


def test_it_goes_out_once_and_a_failure_is_tried_again_a_few_times():
    ctl = Control()
    w, clock = weekly(kyiv(21, 8), ctl)
    w.store.set({"enabled": True, "hour": 9}, kyiv(21, 8))
    tick = lambda: asyncio.run(w.tick())
    assert tick() is False and not ctl.sent
    clock["now"], ctl.status = kyiv(21, 9), 409
    assert tick() is False and len(ctl.sent) == 1
    clock["now"] = kyiv(21, 9, 5)
    assert tick() is False and len(ctl.sent) == 1             # not again within 15 minutes
    clock["now"], ctl.status = kyiv(21, 9, 15), 200
    assert tick() is True and len(ctl.sent) == 2 and w.store.get()["sent_for"] == "2026-12-14"
    clock["now"] = kyiv(21, 10)
    assert tick() is False and len(ctl.sent) == 2
    # the next week the database is down: a few tries, then no more
    ctl2 = Control()
    repo = Repo()
    repo.fail = True
    w, clock = weekly(kyiv(21, 8), ctl2, repo)
    w.store.set({"enabled": True, "hour": 9}, kyiv(21, 8))
    for i in range(10):
        clock["now"] = kyiv(21, 9) + timedelta(minutes=15 * i)
        assert asyncio.run(w.tick()) is False
    assert w.tries[1] == 6 and not ctl2.sent


def test_the_settings_are_behind_the_login():
    ctl = Control()
    c = TestClient(create_app(repo=Repo(), control=ctl, now=lambda: kyiv(23, 12), settings=settings()))
    url = "/api/settings/weekly-report"
    assert c.get(url).status_code == 401 and c.get(url + "/preview").status_code == 401 and c.post(url + "/send", json={}).status_code == 401
    body = c.get(url, auth=AUTH).json()
    assert body == {"enabled": False, "hour": 9, "next_at": None, "telegram": True, "web": {"can_change": True, "reason": None}}
    assert c.get(url + "/preview", auth=AUTH).json()["text"].startswith("📊 Week 14–20 Dec")
    r = c.post(url, json={"enabled": True, "hour": 8}, auth=AUTH)
    assert r.status_code == 200 and r.json()["next_at"] == "2026-12-28T08:00:00+02:00"
    assert c.post(url, json={"enabled": True, "hour": 25}, auth=AUTH).status_code == 400
    assert c.post(url, json={"enabled": True}, auth=AUTH).status_code == 400
    evil = {"Origin": "http://evil.example"}
    assert c.post(url, json={"enabled": True, "hour": 8}, auth=AUTH, headers=evil).status_code == 403
    assert c.post(url + "/send", json={}, auth=AUTH, headers=evil).status_code == 403 and not ctl.sent
    assert c.post(url + "/send", json={}, auth=AUTH).json() == {"sent": True} and len(ctl.sent) == 1
    ctl.status = 409
    r = c.post(url + "/send", json={}, auth=AUTH)
    assert r.status_code == 409 and r.json()["detail"] == "Telegram is not set up."
    assert len(json.dumps({"text": ctl.sent[0]})) < 16384 and len(ctl.sent[0]) < 3500       # what the poller accepts
