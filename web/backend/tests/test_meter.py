"""The Grid meter page: readings, what the inverter counted between them, the file and the routes."""
import json
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app import meter
from app.config import Settings
from app.main import create_app
from app.meter import MeterError, MeterStore, Reading
from app.tariff import Tariff

KYIV = "Europe/Kyiv"
TWO = Tariff(day=4.0, night=2.0, night_start="23:00", night_end="07:00")
ONE = Tariff(day=4.0)
NOW = datetime(2026, 12, 4, 10, 2, tzinfo=timezone.utc)          # 12:02 in Kyiv (UTC+2)
AUTH = ("me", "pw")


def kyiv(d, h, mi=0):
    return datetime(2026, 12, d, h, mi, tzinfo=timezone.utc) - timedelta(hours=2)


def house(start, stop, step=15, day=0.1, night=0.2, off=()):
    """Counter rows of a house importing `day`/`night` kWh per quarter-hour; `off` are (from, to) without readings."""
    rows, today, life, t, last = [], 0.0, 1000.0, start, None
    while t < stop:
        local = t + timedelta(hours=2)
        if last is not None and local.date() != last:
            today = 0.0
        last = local.date()
        inc = (night if local.hour >= 23 or local.hour < 7 else day) * step / 15
        today, life = today + inc, life + inc
        if not any(a <= t < b for a, b in off):
            rows += [(t, "grid_import_today", round(today, 3)), (t, "grid_import_total", float(int(life)))]
        t += timedelta(minutes=step)
    return rows


def use(rows, a, b, tariff=lambda t: TWO):
    return meter.usage(rows, a, b, KYIV, tariff)


# ---------------------------------------------------------------- what the inverter counted
def test_usage_splits_the_import_between_two_readings_into_zones():
    u = use(house(kyiv(1, 0), kyiv(3, 12)), kyiv(1, 9), kyiv(3, 9))
    assert u["day"] == pytest.approx(2 * 64 * 0.1) and u["night"] == pytest.approx(2 * 32 * 0.2)     # two days of 16 h + 8 h
    assert u["day_cost"] == pytest.approx(u["day"] * 4) and u["night_cost"] == pytest.approx(u["night"] * 2)
    assert u["split"] and u["unsplit_kwh"] == 0 and u["missing_h"] == 0


def test_usage_counts_nothing_from_before_the_reading():
    rows = house(kyiv(1, 0), kyiv(1, 12))
    assert use(rows, kyiv(1, 9), kyiv(1, 10))["kwh"] == pytest.approx(0.4)


def test_usage_needs_the_counter_at_the_first_reading():
    rows = house(kyiv(2, 0), kyiv(3, 0))
    assert use(rows, kyiv(1, 9), kyiv(3, 0)) is None                # the inverter was not monitored yet
    assert use([], kyiv(1, 9), kyiv(3, 0)) is None
    assert use(house(kyiv(1, 0), kyiv(1, 9)), kyiv(1, 9), kyiv(3, 9)) is None      # nothing after it


def test_a_gap_within_a_day_loses_nothing():
    rows = house(kyiv(1, 0), kyiv(2, 12), off=[(kyiv(1, 12), kyiv(1, 15))])
    u = use(rows, kyiv(1, 9), kyiv(2, 9))
    assert u["kwh"] == pytest.approx(64 * 0.1 + 32 * 0.2) and u["unsplit_kwh"] == 0
    assert u["missing_h"] == pytest.approx(3.25)


def test_a_gap_over_midnight_is_filled_from_the_lifetime_counter():
    rows = house(kyiv(1, 0), kyiv(3, 12), off=[(kyiv(1, 18), kyiv(2, 8))])
    u = use(rows, kyiv(1, 9), kyiv(3, 9))
    assert u["kwh"] == pytest.approx(2 * (64 * 0.1 + 32 * 0.2), abs=1)     # the lifetime counter has whole kWh
    assert u["unsplit_kwh"] == pytest.approx(20 * 0.1 + 4 * 0.2, abs=1)     # 18:00 to midnight, in no zone
    assert u["day"] + u["night"] + u["unsplit_kwh"] == pytest.approx(u["kwh"])


def test_a_one_price_tariff_is_not_split():
    rows = house(kyiv(1, 0), kyiv(3, 12))
    assert not use(rows, kyiv(1, 9), kyiv(3, 9), lambda t: ONE)["split"]
    assert not use(rows, kyiv(1, 9), kyiv(3, 9), lambda t: ONE if t < kyiv(2, 0) else TWO)["split"]
    assert use(rows, kyiv(1, 9), kyiv(3, 9), lambda t: None)["day_cost"] == 0


# ---------------------------------------------------------------- meter against inverter
def rd(d, day=None, night=None, total=None):
    return Reading(id="x", at=kyiv(d, 9), day=day, night=night, total=total)


USED = {"day": 30.4, "night": 108.2, "kwh": 138.6, "split": True, "day_cost": 121.6, "night_cost": 216.4, "unsplit_kwh": 0.0, "missing_h": 0.0}


def test_period_puts_the_meter_next_to_the_inverter():
    p = meter.period(rd(1, 8475, 5331, 13806), rd(3, 8506, 5440, 13946), USED, TWO)
    assert (p["day"], p["night"], p["kwh"], p["total_kwh"]) == (31, 109, 140, 140)
    assert p["cost"] == 31 * 4 + 109 * 2 and p["rounding_kwh"] == 2 and not p["reset"]
    assert p["inverter"] == {"day": 30.4, "night": 108.2, "kwh": 138.6, "unsplit_kwh": 0.0, "missing_h": 0.0, "cost": 338.0}


def test_period_prices_with_the_average_of_the_period():
    """Half the day-zone import before a price change, half after: the meter's kWh get the price in between."""
    p = meter.period(rd(1, 0, 0), rd(3, 10, 0), {**USED, "day": 10.0, "day_cost": 50.0}, TWO)
    assert p["cost"] == 50.0
    assert meter.period(rd(1, 0, 0), rd(3, 10, 5), None, TWO)["cost"] == 50.0        # no inverter data: the tariff at the reading
    assert meter.period(rd(1, 0, 0), rd(3, 10, 5), USED, None)["cost"] is None


def test_period_of_a_one_zone_meter():
    used = {**USED, "day": 20.0, "night": 0.0, "kwh": 20.0, "day_cost": 80.0, "night_cost": 0.0, "split": False}
    p = meter.period(rd(1, total=100), rd(3, total=121.5), used, ONE)
    assert (p["day"], p["night"], p["kwh"], p["cost"], p["rounding_kwh"]) == (None, None, 21.5, 86.0, 0.1)
    assert p["inverter"]["day"] is None and p["inverter"]["kwh"] == 20.0


def test_a_lower_number_is_a_new_meter():
    p = meter.period(rd(1, 8475, 5331), rd(3, 3, 10), USED, TWO)
    assert p["reset"] and p["kwh"] is None and p["cost"] is None and p["day"] is None


def test_zones_and_a_total_cannot_be_compared():
    p = meter.period(rd(1, total=100), rd(3, 50, 60), USED, TWO)
    assert p["kwh"] is None and not p["reset"]


def test_expected_adds_what_the_inverter_counted():
    assert meter.expected(rd(1, 8475, 5331, 13806), USED) == {"day": 8505.4, "night": 5439.2, "total": 13944.6}
    assert meter.expected(rd(1, 8475, 5331), {**USED, "split": False}) == {"day": None, "night": None, "total": None}
    assert meter.expected(rd(1, 1, 1), None) is None


# ---------------------------------------------------------------- input and the file
@pytest.mark.parametrize("bad", [
    {}, {"day": 1}, {"night": 1}, {"day": 1, "total": 5}, {"total": -1}, {"total": "5"}, {"total": True}, {"total": 1e12}, {"total": float("nan")},
])
def test_bad_numbers(bad):
    with pytest.raises(MeterError):
        meter.parse_values(bad)


def test_the_time_is_the_sites_and_never_in_the_future():
    assert meter.parse_at("2026-12-01T09:20", KYIV, NOW) == kyiv(1, 9, 20)
    assert meter.parse_at(None, KYIV, NOW + timedelta(seconds=31)) == NOW
    for bad in ("2026-12-04T12:03", "2026-12-32T09:00", "2026-12-01", 5, "0001-01-01T00:00", "1990-01-01T00:00"):
        with pytest.raises(MeterError):
            meter.parse_at(bad, KYIV, NOW)


def V(day, night, total=None):
    return {"day": day, "night": night, "total": total}


def test_the_store_keeps_time_order_and_survives_a_restart(tmp_path):
    path = tmp_path / "m.json"
    st = MeterStore(str(path))
    b = st.save(kyiv(3, 9), V(20, 30))
    a = st.save(kyiv(1, 9), V(10, 15))
    assert [r.id for r in MeterStore(str(path)).all()] == [a.id, b.id]
    assert st.before(kyiv(3, 9)) == a and st.before(kyiv(1, 9)) is None
    assert st.before(kyiv(4, 9), skip=b.id) == a
    with pytest.raises(MeterError, match="already a reading"):
        st.save(kyiv(1, 9), V(1, 1))
    st.delete(a.id)
    assert MeterStore(str(path)).all() == [b]
    with pytest.raises(MeterError, match="no longer exists"):
        st.delete(a.id)


def test_changed_numbers_are_not_sent_yet(tmp_path):
    st = MeterStore(str(tmp_path / "m.json"))
    r = st.save(kyiv(1, 9), V(10, 15))
    st.mark_sent(r.id, "2026-12-01")
    assert st.save(kyiv(1, 10), V(10, 15), r.id).sent == "2026-12-01"           # only the time moved
    assert st.save(kyiv(1, 10), V(11, 15), r.id).sent is None
    assert len(st.all()) == 1


def test_a_broken_file_is_kept_aside(tmp_path):
    path = tmp_path / "m.json"
    path.write_text('{"readings": [{"id": "a"}]}')
    assert MeterStore(str(path)).all() == []
    assert (tmp_path / "m.json.corrupt").exists()


# ---------------------------------------------------------------- routes
class Repo:
    def __init__(self, fail=False):
        self.calls, self.fail = [], fail

    def window_max(self, fields, start, every, stop=None):
        self.calls.append((start, every, stop))
        if self.fail:
            raise ConnectionError("refused")
        step = {"1m": 1, "15m": 15}[every]
        return [r for r in house(kyiv(1, 0) - timedelta(days=1), NOW, step=step) if start <= r[0] < stop]


class Ctl:
    pass


def client(tmp_path, auth="me:pw", fail=False, **kw):
    repo = Repo(fail)
    s = Settings(static_dir="/nonexistent", tz=KYIV, basic_auth=auth, auth_settings_only=True, tariff_day=4.0, tariff_night=2.0,
                 meter_file=str(tmp_path / "meter.json"), **kw)
    return TestClient(create_app(repo=repo, control=Ctl(), settings=s, now=lambda: NOW)), repo


def post(c, path="", auth=AUTH, headers=None, **body):
    return c.post(f"/api/settings/meter{path}", json=body, auth=auth, headers=headers)


def test_an_empty_page(tmp_path):
    c, repo = client(tmp_path)
    b = c.get("/api/meter").json()
    assert b["readings"] == [] and b["now"] is None and b["zones"] and b["web"]["can_change"] and not repo.calls


def test_add_check_edit_send_and_delete(tmp_path):
    c, _ = client(tmp_path)
    assert post(c, at="2026-12-01T09:00", day=100, night=50, total=150).status_code == 200
    chk = post(c, "/check", at="2026-12-03T09:00", day=113, night=63, total=176).json()
    assert chk["expected"] == {"day": 112.8, "night": 62.8, "total": 175.6} and chk["previous"]["day"] == 100
    assert chk["period"]["kwh"] == 26 and chk["period"]["inverter"]["kwh"] == 25.6
    assert len(c.get("/api/meter").json()["readings"]) == 1                     # a check saves nothing
    b = post(c, at="2026-12-03T09:00", day=113, night=63, total=176).json()
    new, old = b["readings"]
    assert new["period"]["from"] == old["at"] and old["period"] is None and b["count"] == 2
    assert b["now"]["day"] == pytest.approx(113 + 6.4 + 3 * 4 * 0.1, abs=0.01)    # to 12:00 on the 4th: a whole day, then 3 hours in the day zone
    b = post(c, "/sent", id=new["id"], sent=True).json()
    assert b["readings"][0]["sent"] == "2026-12-04"
    b = post(c, id=new["id"], at="2026-12-03T09:00", day=114, night=63, total=177).json()
    assert b["readings"][0]["day"] == 114 and b["readings"][0]["sent"] is None and b["count"] == 2
    assert post(c, "/delete", id=new["id"]).json()["count"] == 1
    assert json.loads((tmp_path / "meter.json").read_text())["readings"][0]["day"] == 100


def test_two_readings_on_one_day_use_the_one_minute_steps(tmp_path):
    c, repo = client(tmp_path)
    post(c, at="2026-12-02T09:05", day=100, night=50)
    b = post(c, at="2026-12-02T10:05", day=100, night=50).json()
    assert b["readings"][0]["period"]["inverter"]["kwh"] == pytest.approx(0.4, abs=0.02)
    assert (kyiv(2, 9, 5) - meter.LOOKBACK, "1m", kyiv(2, 10, 5)) in repo.calls


def test_comparisons_are_cached_and_the_card_asks_for_one(tmp_path):
    c, repo = client(tmp_path)
    for d in (1, 2, 3):
        post(c, at=f"2026-12-0{d}T09:00", day=d, night=d)
    n = len(repo.calls)
    assert len(c.get("/api/meter").json()["readings"]) == 3 and len(repo.calls) == n
    b = c.get("/api/meter?limit=1").json()
    assert len(b["readings"]) == 1 and b["count"] == 3 and b["readings"][0]["period"]["kwh"] == 2


def test_readings_are_shown_and_saved_without_the_database(tmp_path):
    c, _ = client(tmp_path, fail=True)
    post(c, at="2026-12-01T09:00", day=100, night=50)
    r = post(c, at="2026-12-03T09:00", day=110, night=70)
    b = r.json()
    assert r.status_code == 200 and not b["database"] and b["now"] is None
    assert b["readings"][0]["period"]["kwh"] == 30 and b["readings"][0]["period"]["inverter"] is None


def test_reading_is_open_and_changing_is_not(tmp_path):
    c, _ = client(tmp_path)
    assert c.get("/api/meter").status_code == 200
    assert c.get("/api/settings/meter").status_code == 401 and c.get("/api/settings/meter", auth=AUTH).json()["can_change"]
    for path in ("", "/check", "/sent", "/delete"):
        assert post(c, path, auth=None, total=1).status_code == 401
        assert post(c, path, headers={"Origin": "http://evil.example"}, total=1).status_code == 403
    assert post(client(tmp_path, auth="")[0], auth=None, total=1).status_code == 403


@pytest.mark.parametrize("path,body", [
    ("", {"day": 1}), ("", {"total": 1, "x": 1}), ("", {"id": 5, "total": 1}), ("", {"id": "nope", "total": 1}),
    ("", {"at": "2027-01-01T00:00", "total": 1}), ("/sent", {"id": "nope", "sent": True}), ("/sent", {"id": "a", "sent": 1}), ("/delete", {}),
])
def test_bad_requests(tmp_path, path, body):
    assert post(client(tmp_path)[0], path, **body).status_code == 400


def test_csv(tmp_path):
    c, _ = client(tmp_path)
    post(c, at="2026-12-01T09:00", day=100, night=50, total=150)
    post(c, at="2026-12-03T09:00", day=113, night=63, total=176)
    lines = c.get("/api/export/meter.csv?sep=;").text.splitlines()
    assert lines[0].startswith("time;day;night;total;meter_kwh;inverter_kwh;difference_kwh")
    assert lines[1].startswith("2026-12-01T09:00:00+02:00;100;50;150;;;;")
    assert lines[2].startswith("2026-12-03T09:00:00+02:00;113;63;176;26;25,6;0,4;13;12,8;13;12,8;78;UAH")
