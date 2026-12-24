from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from app import night
from app.config import Settings
from app.main import create_app
from app.tariff import Tariff

TZ = "Europe/Kyiv"
Z = ZoneInfo(TZ)
TWO = Tariff(day=4.32, night=2.16, night_start="23:00", night_end="07:00")
ONE = Tariff(day=4.32)


def kyiv(mo, d, h, mi=0):
    return datetime(2026, mo, d, h, mi, tzinfo=Z)


@pytest.mark.parametrize("moment,tf,cycle", [
    (kyiv(12, 19, 23, 30), TWO, date(2026, 12, 20)),        # a night minute before midnight: the day zone after it
    (kyiv(12, 20, 2), TWO, date(2026, 12, 20)),
    (kyiv(12, 20, 6, 59), TWO, date(2026, 12, 20)),
    (kyiv(12, 20, 7), TWO, date(2026, 12, 20)),             # the day zone starts at night_end
    (kyiv(12, 20, 22, 59), TWO, date(2026, 12, 20)),
    (kyiv(12, 20, 5), Tariff(4.32, 2.16, "00:00", "06:00"), date(2026, 12, 20)),
    (kyiv(12, 20, 23), Tariff(4.32, 2.16, "00:00", "06:00"), date(2026, 12, 20)),
    (kyiv(12, 20, 0, 30), Tariff(4.32, 2.16, "01:00", "06:00"), date(2026, 12, 19)),   # a day minute before night_end
])
def test_cycle_date(moment, tf, cycle):
    assert night.cycle_date(moment, tf) == cycle


CHARGE = [(kyiv(12, 19, 22, 45), 1.0),   # baseline row (yesterday's counter, a day-zone charge)
          (kyiv(12, 19, 23, 0), 2.0),    # night +1.0
          (kyiv(12, 20, 0, 0), 0.5),     # the counter reset at midnight: night +0.5
          (kyiv(12, 20, 6, 45), 6.0)]    # night +5.5
DISCHARGE = [(kyiv(12, 20, 8), 1.0), (kyiv(12, 20, 12), 4.0), (kyiv(12, 20, 18), 6.3)]
ROWS = [(t.astimezone(timezone.utc), "battery_charge_today", v) for t, v in CHARGE] + \
       [(t.astimezone(timezone.utc), "battery_discharge_today", v) for t, v in DISCHARGE]


def test_cycles_put_night_charge_and_day_discharge_in_one_cycle():
    c = night.battery_cycles(ROWS, TZ, lambda t: TWO, since=kyiv(12, 19, 23).astimezone(timezone.utc))
    assert list(c) == [date(2026, 12, 20)]
    assert c[date(2026, 12, 20)] == pytest.approx({"night_kwh": 7.0, "night_cost": 7.0 * 2.16, "day_kwh": 6.3, "day_value": 6.3 * 4.32,
                                                   "charged": 7.0, "discharged": 6.3})
    assert night.battery_cycles(ROWS, TZ, lambda t: ONE) == {}                     # one price: nothing to shift


def test_saving_counts_day_use_up_to_the_night_charge_less_losses():
    c = {"night_kwh": 7.0, "night_cost": 7.0 * 2.16, "day_kwh": 6.3, "day_value": 6.3 * 4.32, "charged": 7.0, "discharged": 6.3}
    s = night.cycle_saving(c, 0.9)
    assert s["shifted_kwh"] == pytest.approx(6.3)
    assert s["saved"] == pytest.approx(6.3 * 4.32 - 7.0 * 2.16, abs=0.01)
    more_used = {**c, "day_kwh": 9.0, "day_value": 9.0 * 4.32}                 # only what came from the night charge counts
    assert night.cycle_saving(more_used, 0.9)["shifted_kwh"] == pytest.approx(6.3)
    nothing = {**c, "night_kwh": 0.0, "night_cost": 0.0}
    assert night.cycle_saving(nothing, 0.9) == {"charged_night_kwh": 0.0, "shifted_kwh": 0.0, "saved": 0.0}


def test_efficiency_is_measured_and_bounded():
    assert night.efficiency({}) == night.DEFAULT_EFFICIENCY
    assert night.efficiency({date(2026, 12, 1): {"charged": 10.0, "discharged": 9.2}}) == pytest.approx(0.92)
    assert night.efficiency({date(2026, 12, 1): {"charged": 10.0, "discharged": 5.0}}) == 0.75
    assert night.efficiency({date(2026, 12, 1): {"charged": 10.0, "discharged": 11.0}}) == 1.0


def test_savings_blocks_today_month_total_and_days():
    one = {"night_kwh": 7.0, "night_cost": 7.0 * 2.16, "day_kwh": 6.3, "day_value": 6.3 * 4.32, "charged": 7.0, "discharged": 6.3}
    cycles = {date(2026, 11, 30): one, date(2026, 12, 19): one, date(2026, 12, 20): one, date(2026, 12, 21): one}
    s = night.savings(cycles, date(2026, 12, 20), 0.9)
    each = night.cycle_saving(one, 0.9)["saved"]
    assert s["today"]["saved"] == pytest.approx(each)
    assert s["month"]["saved"] == pytest.approx(2 * each)
    assert s["total"]["saved"] == pytest.approx(3 * each) and s["total"]["since"] == "2026-11-30"    # never a cycle still to come
    assert len(s["days"]) == 14 and s["days"][-1] == {"date": "2026-12-20", "saved": each} and s["days"][0]["saved"] == 0.0


FLAT = {h: 400.0 for h in range(24)}


def test_load_profile_by_local_hour_with_gaps_filled():
    times = [kyiv(12, 19, 11).astimezone(timezone.utc), kyiv(12, 20, 11).astimezone(timezone.utc), kyiv(12, 20, 15).astimezone(timezone.utc)]
    p = night.load_profile(times, [300.0, 500.0, 1000.0], TZ)    # stamped at the window's end: hours 10 and 14
    assert p[10] == 400.0 and p[14] == 1000.0 and p[3] == 700.0
    assert night.load_profile([], [], TZ) == {}


def test_plan_for_tonight_covers_tomorrows_day_zone():
    p = night.plan(kyiv(12, 20, 20, 45), TZ, TWO, soc=34, floor=20, max_soc=100, capacity_kwh=10.24, profile=FLAT, schedule_soc=70)
    assert p["charging_now"] is False
    assert p["day_need_kwh"] == 6.4                          # 16 h at 400 W
    assert p["target_soc"] == 90                             # 20 + 62.5 + 5, rounded up to 5
    assert p["can_give_kwh"] == pytest.approx(7.2) and p["enough"] is True
    assert p["schedule_soc"] == 70 and p["now_soc"] == 34 and p["outage"] is None


def test_plan_during_the_night_is_for_the_day_zone_after_it():
    p = night.plan(kyiv(12, 21, 2), TZ, TWO, soc=50, floor=20, max_soc=100, capacity_kwh=10.24, profile=FLAT)
    assert p["charging_now"] is True and p["day_need_kwh"] == 6.4


def test_plan_that_cannot_cover_the_day_is_capped_at_the_maximum():
    p = night.plan(kyiv(12, 20, 20, 45), TZ, TWO, soc=34, floor=20, max_soc=95, capacity_kwh=10.24, profile={h: 800.0 for h in range(24)})
    assert p["target_soc"] == 95 and p["capped"] is True and p["enough"] is False


def test_a_planned_outage_raises_the_target_when_it_needs_more():
    small = {h: 100.0 for h in range(24)}                    # 1.6 kWh a day zone: 20 + 15.6 + 5 -> 45 %
    plain = night.plan(kyiv(12, 20, 20, 45), TZ, TWO, soc=34, floor=20, max_soc=100, capacity_kwh=10.24, profile=small)
    assert plain["target_soc"] == 45
    big = {**small, **{h: 1500.0 for h in range(10, 14)}}   # an outage 10:00-14:00 at 1.5 kW: 6 kWh
    night_out = (kyiv(12, 21, 1), kyiv(12, 21, 5))           # at night, before the charge is done: 4 h at 100 W
    assert night.plan(kyiv(12, 20, 20, 45), TZ, TWO, soc=34, floor=20, max_soc=100, capacity_kwh=10.24, profile=small,
                      outage=night_out)["outage"]["need_soc"] == 25
    o = (kyiv(12, 21, 10), kyiv(12, 21, 14))
    p = night.plan(kyiv(12, 20, 20, 45), TZ, TWO, soc=34, floor=20, max_soc=100, capacity_kwh=10.24, profile=big, outage=o)
    assert p["outage"] == {"date": "2026-12-21", "start": "10:00", "end": "14:00", "need_soc": 80}     # 20 + 58.6 -> 80
    assert p["target_soc"] == 100                            # the day zone itself takes 7.2 kWh, the outage hours included
    later = (kyiv(12, 22, 10), kyiv(12, 22, 14))             # after the planned day zone: not counted
    assert night.plan(kyiv(12, 20, 20, 45), TZ, TWO, soc=34, floor=20, max_soc=100, capacity_kwh=10.24, profile=big, outage=later)["outage"] is None


def soc_series(start, stop, fn, step=timedelta(minutes=5)):
    times, vals, t = [], [], start
    while t < stop:
        times.append((t + step).astimezone(timezone.utc))      # stamped at the window's end
        vals.append(fn(t))
        t += step
    return times, vals


def test_last_cycle_finds_the_charge_the_empty_time_and_what_was_bought_after():
    def soc(t):
        if t < kyiv(12, 19, 23):
            return 25.0
        if t < kyiv(12, 20, 7):
            return min(70.0, 25 + (t - kyiv(12, 19, 23)).total_seconds() / 3600 * 9)
        return max(20.0, 70 - (t - kyiv(12, 20, 7)).total_seconds() / 3600 * 4.5)   # 50 points in 11 h 7 min
    times, vals = soc_series(kyiv(12, 19, 20), kyiv(12, 20, 20, 45), soc)
    imports = [(kyiv(12, 20, 17, 45).astimezone(timezone.utc), 2.0)] + \
              [((kyiv(12, 20, 18) + timedelta(minutes=15 * i)).astimezone(timezone.utc), 2.0 + 0.2 * (i + 1)) for i in range(11)]
    last = night.last_cycle(kyiv(12, 20, 20, 45), TZ, TWO, 20, times, vals, imports)
    assert last["date"] == "2026-12-20" and last["ongoing"] is True and last["charged_to"] == 70
    assert last["ran_out_at"] == "17:55"                    # the first 5 minutes at or under floor + 1
    assert last["bought_day_kwh"] == pytest.approx(2.2) and last["bought_day_cost"] == pytest.approx(2.2 * 4.32, abs=0.01)
    at_night = night.last_cycle(kyiv(12, 21, 1), TZ, TWO, 20, times, vals, imports)   # tonight's charge still going
    assert at_night["date"] == "2026-12-20" and at_night["ongoing"] is False
    assert night.last_cycle(kyiv(12, 20, 20, 45), TZ, TWO, 20, [], [], []) is None


def test_schedule_soc_takes_the_night_charge_slot():
    slot = {"slot": 1, "enabled": True, "soc": 70, "current_a": 50, "voltage": 0, "start": "23:00", "end": "07:00"}
    day = {**slot, "slot": 2, "soc": 40, "start": "12:00", "end": "13:00"}
    assert night.schedule_soc({"time_of_use_mode": True, "tou": {"charge": [day, slot]}}, TWO) == 70
    assert night.schedule_soc({"time_of_use_mode": True, "tou": {"charge": [day]}}, TWO) == 40
    assert night.schedule_soc({"time_of_use_mode": False, "tou": {"charge": [slot]}}, TWO) is None
    assert night.schedule_soc(None, TWO) is None


# ---------------------------------------------------------------- the route
class Repo:
    def first_time(self):
        return kyiv(12, 1, 0).astimezone(timezone.utc)

    def window_max(self, fields, start, every, stop=None):
        return [r for r in ROWS if r[1] in fields and r[0] >= start and (stop is None or r[0] < stop)]

    def latest(self):
        return kyiv(12, 20, 20, 45).astimezone(timezone.utc), {"battery_soc": 34.0}

    def history_between(self, fields, start, stop, every, agg):
        if fields == ["total_load_power"]:
            ts = [start + timedelta(hours=i + 1) for i in range(int((stop - start).total_seconds() // 3600))]
            return ts, {"total_load_power": [400.0] * len(ts)}
        return [], {f: [] for f in fields}


class Control:
    def __init__(self, capacity=10.24):
        self.capacity = capacity

    def cached_settings(self):
        return 200, {"time_of_use_mode": True, "reserve_mode": False,
                     "battery": {"overdischarge_soc": 20, "max_charge_soc": 100, "backup_soc": 30},
                     "tou": {"charge": [{"slot": 1, "enabled": True, "soc": 70, "start": "23:00", "end": "07:00"}]}}

    def devices(self):
        return 200, {"battery": {"capacity_kwh": self.capacity, "overdischarge_soc": 20, "max_charge_soc": 100}}

    def outages(self):
        return 200, {"configured": True, "next": {"start": kyiv(12, 21, 10).isoformat(), "end": kyiv(12, 21, 14).isoformat()}}


def client(tf=TWO, control=None):
    s = Settings(static_dir="/nonexistent", tz=TZ, tariff_day=tf.day, tariff_night=tf.night,
                 tariff_night_start=tf.night_start or "23:00", tariff_night_end=tf.night_end or "07:00", tariff_file=None)
    app = create_app(repo=Repo(), control=control or Control(), settings=s, now=lambda: kyiv(12, 20, 20, 45).astimezone(timezone.utc))
    return TestClient(app)


def test_route_needs_a_two_zone_tariff():
    body = client(ONE).get("/api/night-charging").json()
    assert body["configured"] is False


def test_route_answers_savings_and_plan():
    body = client().get("/api/night-charging").json()
    assert body["configured"] is True and body["today"] == "2026-12-20"
    assert body["savings"]["today"]["charged_night_kwh"] == pytest.approx(7.0)
    eta = 6.3 / 8.0                                          # measured: the 22:45 day-zone charge counts as charged too
    assert body["savings"]["efficiency"] == pytest.approx(eta, abs=0.001)
    assert body["savings"]["today"]["shifted_kwh"] == pytest.approx(7.0 * eta, abs=0.01)
    p = body["plan"]
    assert p["target_soc"] == 90 and p["schedule_soc"] == 70 and p["now_soc"] == 34 and p["outage"]["need_soc"] == 40
    assert body["plan_missing"] is None


def test_route_without_a_battery_capacity_has_no_plan():
    body = client(control=Control(capacity=None)).get("/api/night-charging").json()
    assert body["plan"] is None and body["plan_missing"] == "capacity" and body["savings"]["today"]["shifted_kwh"] > 0


# ---------------------------------------------------------------- battery runtime
EVENING = {h: (300.0 if h < 17 else 500.0 if h < 22 else 450.0) for h in range(24)}


def test_runtime_runs_out_before_the_night_rate_and_counts_the_grid_after():
    r = night.runtime(kyiv(12, 20, 14), TZ, TWO, soc=48, floor=20, capacity_kwh=10.24, profile=EVENING)
    # 28 % of 10.24 kWh = 2867 Wh: 900 by 17:00, then 500 W for 3.93 h -> 20:56, shown as 20:55
    assert datetime.fromtimestamp(r["runs_out_at"], Z).strftime("%H:%M") == "20:55"
    assert r["after_charge"] is False and r["start_soc"] == 48 and r["soc_at_end"] is None
    assert r["points"][0] == {"t": round(kyiv(12, 20, 14).timestamp()), "soc": 48.0} and r["points"][-1]["soc"] == 20
    assert r["night_start"] == round(kyiv(12, 20, 23).timestamp())
    assert r["grid_after"]["kwh"] == pytest.approx(1.0 * 0.5 + 0.45 + 0.03, abs=0.05)      # 20:56-22:00 at 500 W, 22-23 at 450 W
    assert r["grid_after"]["cost"] == pytest.approx(r["grid_after"]["kwh"] * 4.32, abs=0.03)
    assert r["busiest"] == {"from": "17:00", "to": "21:00", "w": 500}     # within the span, which ends at 20:56


def test_runtime_that_lasts_until_the_night_rate_says_what_is_left():
    r = night.runtime(kyiv(12, 20, 14), TZ, TWO, soc=90, floor=20, capacity_kwh=10.24, profile=EVENING)
    assert r["runs_out_at"] is None and r["grid_after"] is None
    assert r["soc_at_end"] == 52                                  # 90 - 3850 Wh / 102.4 Wh per %
    assert r["points"][-1]["t"] == r["night_start"]


def test_runtime_during_the_night_starts_after_the_charge():
    r = night.runtime(kyiv(12, 21, 1), TZ, TWO, soc=40, floor=20, capacity_kwh=10.24, profile=EVENING, schedule_soc=70)
    assert r["after_charge"] is True and r["start"] == round(kyiv(12, 21, 7).timestamp()) and r["start_soc"] == 70
    assert r["night_start"] == round(kyiv(12, 21, 23).timestamp())


def test_runtime_without_a_night_rate_looks_24_hours_ahead():
    r = night.runtime(kyiv(12, 20, 14), TZ, ONE, soc=100, floor=20, capacity_kwh=40, profile=FLAT)
    assert r["night_start"] is None and r["runs_out_at"] is None
    assert r["horizon_end"] == round(kyiv(12, 21, 14).timestamp()) and r["busiest"] is None    # a flat profile has none
    empty = night.runtime(kyiv(12, 20, 14), TZ, ONE, soc=20, floor=20, capacity_kwh=10, profile=FLAT)
    assert empty["runs_out_at"] == round(kyiv(12, 20, 14).timestamp())


def test_runtime_route():
    body = client().get("/api/battery-runtime").json()
    assert body["available"] is True and body["start_soc"] == 34 and body["currency"] == "UAH"
    assert client(control=Control(capacity=None)).get("/api/battery-runtime").json() == {"available": False, "missing": "capacity"}


def test_runtime_route_in_a_power_cut_counts_down_to_the_backup_floor(monkeypatch):
    class Reserve(Control):                                  # reserve mode keeps 30 % while the grid is up
        def cached_settings(self):
            st, body = super().cached_settings()
            return st, {**body, "reserve_mode": True}

        def devices(self):
            st, body = super().devices()
            return st, {**body, "backup": {"floor_pct": 25}}

    assert client(control=Reserve()).get("/api/battery-runtime").json()["floor"] == 30
    monkeypatch.setattr(Repo, "latest", lambda self: (kyiv(12, 20, 20, 45).astimezone(timezone.utc), {"battery_soc": 34.0, "grid_voltage": 2.5}))
    assert client(control=Reserve()).get("/api/battery-runtime").json()["floor"] == 25
    assert client().get("/api/battery-runtime").json()["floor"] == 20          # no device details: the normal floor
