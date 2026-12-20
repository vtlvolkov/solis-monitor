"""Night charging: what charging the battery at the night rate saved, and how far to charge tonight.

Pure functions, tested on their own; routes/night.py reads the data and the poller's caches and calls them.

A *cycle* is one night zone and the day zone after it, named by the local date of that day zone (the night of the
19th to the 20th and the day of the 20th are the cycle of the 20th). The battery's daily counters
(battery_charge_today / battery_discharge_today) are turned into what each 15-minute window added (see
shaping.counter_increments) and each window is put in its cycle's night or day zone by the tariff in force then.

Saving of one cycle: the battery energy used in the day zone, up to what was charged in the night before it (less the
round-trip losses), is worth the day price; charging it cost the night price for what went in. Energy charged in the
day zone (from the grid at the day price, or later from panels) saves nothing here, so it is not counted.
"""
from datetime import date, datetime, time, timedelta
from math import ceil
from zoneinfo import ZoneInfo

from .shaping import _minutes, counter_increments, in_window

COUNTERS = ("battery_charge_today", "battery_discharge_today")
DEFAULT_EFFICIENCY = 0.9          # round trip, until enough has been charged to measure it
EFFICIENCY_BOUNDS = (0.75, 1.0)
MIN_KWH_FOR_EFFICIENCY = 5.0
MARGIN_PCT = 5                    # added to the plan's target, then rounded up to 5 %
LOAD_DAYS = 14


def two_zone(tf) -> bool:
    return bool(tf and tf.night is not None and tf.night_start and tf.night_end)


def cycle_date(local: datetime, tf) -> date:
    """The cycle a local moment belongs to: a night minute belongs to the day zone that follows it, a day minute to its
    own day zone (which starts at night_end)."""
    m, end = local.hour * 60 + local.minute, _minutes(tf.night_end)
    if in_window(m, tf.night_start, tf.night_end):
        return local.date() if m < end else local.date() + timedelta(days=1)
    return local.date() if m >= end else local.date() - timedelta(days=1)


def battery_cycles(rows, tz: str, tariff_at, since: datetime | None = None) -> dict[date, dict]:
    """rows: (window_start_utc, field, max of the counter), for COUNTERS. Per cycle: kWh charged in its night zone and
    what it cost, kWh discharged in its day zone and what that energy would have cost at the day price; plus every
    charge and discharge (for the round-trip efficiency). Windows under a one-price tariff belong to no cycle, and
    windows before `since` (the baseline rows a query starts with) are left out."""
    zone = ZoneInfo(tz)
    out: dict[date, dict] = {}
    for t, _d, field, inc in counter_increments((r for r in rows if r[1] in COUNTERS), tz):
        tf = tariff_at(t)
        if not two_zone(tf) or inc <= 0 or (since is not None and t < since):
            continue
        local = t.astimezone(zone)
        night = in_window(local.hour * 60 + local.minute, tf.night_start, tf.night_end)
        c = out.setdefault(cycle_date(local, tf), {"night_kwh": 0.0, "night_cost": 0.0, "day_kwh": 0.0, "day_value": 0.0,
                                                   "charged": 0.0, "discharged": 0.0})
        if field == "battery_charge_today":
            c["charged"] += inc
            if night:
                c["night_kwh"] += inc
                c["night_cost"] += inc * tf.night
        else:
            c["discharged"] += inc
            if not night:
                c["day_kwh"] += inc
                c["day_value"] += inc * tf.day
    return out


def efficiency(cycles: dict[date, dict]) -> float:
    """Discharged ÷ charged over the cycles given, within EFFICIENCY_BOUNDS; DEFAULT_EFFICIENCY with too little data."""
    charged = sum(c["charged"] for c in cycles.values())
    if charged < MIN_KWH_FOR_EFFICIENCY:
        return DEFAULT_EFFICIENCY
    lo, hi = EFFICIENCY_BOUNDS
    return max(lo, min(hi, sum(c["discharged"] for c in cycles.values()) / charged))


def cycle_saving(c: dict, eta: float) -> dict:
    """{charged_night_kwh, shifted_kwh, saved} of one cycle."""
    shifted = min(c["day_kwh"], c["night_kwh"] * eta)
    saved = 0.0
    if shifted > 0:
        day_price = c["day_value"] / c["day_kwh"]
        night_price = c["night_cost"] / c["night_kwh"]
        saved = shifted * day_price - shifted / eta * night_price
    return {"charged_night_kwh": round(c["night_kwh"], 2), "shifted_kwh": round(shifted, 2), "saved": round(saved, 2)}


def savings(cycles: dict[date, dict], today: date, eta: float, days: int = 14) -> dict:
    """Today's cycle, this month's, every cycle given (since the first reading), and the last `days` cycles' savings."""
    per = {d: cycle_saving(c, eta) for d, c in cycles.items() if d <= today}

    def block(ds):
        return {"charged_night_kwh": round(sum(per[d]["charged_night_kwh"] for d in ds), 2),
                "shifted_kwh": round(sum(per[d]["shifted_kwh"] for d in ds), 2),
                "saved": round(sum(per[d]["saved"] for d in ds), 2)}
    month = [d for d in per if (d.year, d.month) == (today.year, today.month)]
    first = min(per) if per else None
    return {
        "today": block([d for d in per if d == today]),
        "month": block(month),
        "total": {**block(list(per)), "since": first.isoformat() if first else None},
        "days": [{"date": (today - timedelta(days=i)).isoformat(), "saved": per.get(today - timedelta(days=i), {}).get("saved", 0.0)}
                 for i in range(days - 1, -1, -1)],
        "efficiency": round(eta, 3),
    }


# ---------------------------------------------------------------- the plan
def load_profile(times: list[datetime], values: list, tz: str, step: timedelta = timedelta(hours=1)) -> dict[int, float]:
    """Hourly mean load (W, window stamped at its end, as history queries give it) -> local hour -> the mean of that
    hour over the days given. Hours without data are filled with the mean of the others."""
    zone = ZoneInfo(tz)
    acc: dict[int, list[float]] = {}
    for t, v in zip(times, values, strict=False):
        if v is not None:
            acc.setdefault((t - step).astimezone(zone).hour, []).append(float(v))
    if not acc:
        return {}
    prof = {h: sum(vs) / len(vs) for h, vs in acc.items()}
    fill = sum(prof.values()) / len(prof)
    return {h: prof.get(h, fill) for h in range(24)}


def need_kwh(profile: dict[int, float], start: datetime, end: datetime, tz: str) -> float:
    """Energy the usual load takes between two moments, minute by minute."""
    zone = ZoneInfo(tz)
    wh, t = 0.0, start
    while t < end:
        wh += profile.get(t.astimezone(zone).hour, 0.0) / 60
        t += timedelta(minutes=1)
    return wh / 1000


def _at(d: date, hhmm: str, zone: ZoneInfo) -> datetime:
    return datetime.combine(d, time.fromisoformat(hhmm), tzinfo=zone)


def night_containing_or_before(now: datetime, tf, tz: str) -> tuple[datetime, datetime]:
    """(start, end) of the night zone in progress, or else of the last one that started."""
    zone = ZoneInfo(tz)
    local = now.astimezone(zone)
    best = None
    for back in (0, 1, 2):
        d = local.date() - timedelta(days=back)
        start = _at(d, tf.night_start, zone)
        end = _at(d + timedelta(days=1) if _minutes(tf.night_end) <= _minutes(tf.night_start) else d, tf.night_end, zone)
        if start <= local and (best is None or start > best[0]):
            best = (start, end)
    return best


def _round_up(pct: float) -> int:
    return int(ceil(pct / 5.0) * 5)


def plan(now: datetime, tz: str, tf, *, soc: float | None, floor: float, max_soc: float, capacity_kwh: float,
         profile: dict[int, float], schedule_soc: int | None = None, outage: tuple[datetime, datetime] | None = None) -> dict:
    """How far to charge in the coming (or current) night zone to get through the day zone after it at the usual load,
    and, when a planned outage starts before that day zone ends, to start it with enough for its hours."""
    zone = ZoneInfo(tz)
    start, end = night_containing_or_before(now, tf, tz)
    charging_now = start <= now.astimezone(zone) < end
    if not charging_now:                                   # the next night zone
        start, end = start + timedelta(days=1), end + timedelta(days=1)
        start, end = _at(start.date(), tf.night_start, zone), _at(end.date(), tf.night_end, zone)
    day_end = _at(end.date() if _minutes(tf.night_start) > _minutes(tf.night_end) else end.date() + timedelta(days=1),
                  tf.night_start, zone)
    need = need_kwh(profile, end, day_end, tz)
    pct_per_kwh = 100.0 / capacity_kwh
    target = _round_up(floor + need * pct_per_kwh + MARGIN_PCT)
    out_info = None
    if outage and outage[0] < day_end and outage[1] > now:
        o_start, o_end = max(outage[0], now), outage[1]
        need_soc = min(100, _round_up(floor + need_kwh(profile, o_start, o_end, tz) * pct_per_kwh))
        before = need_kwh(profile, end, o_start, tz) * pct_per_kwh if o_start > end else 0.0
        target = max(target, _round_up(need_soc + before))
        ol = o_start.astimezone(zone)
        out_info = {"date": ol.date().isoformat(), "start": ol.strftime("%H:%M"), "end": o_end.astimezone(zone).strftime("%H:%M"),
                    "need_soc": need_soc}
    capped = target > max_soc
    target = int(max(min(target, max_soc), min(max_soc, floor + 5)))
    give = max(0.0, (target - floor) / pct_per_kwh)
    return {
        "charging_now": charging_now, "night_start": tf.night_start, "night_end": tf.night_end,
        "target_soc": target, "capped": capped, "now_soc": None if soc is None else round(soc), "floor_soc": round(floor),
        "max_soc": round(max_soc), "schedule_soc": schedule_soc, "capacity_kwh": round(capacity_kwh, 2),
        "day_need_kwh": round(need, 1), "can_give_kwh": round(give, 1), "enough": give >= need, "outage": out_info,
    }


def last_cycle(now: datetime, tz: str, tf, floor: float, soc_times: list[datetime], soc_values: list,
               import_rows: list[tuple[datetime, float]], step: timedelta = timedelta(minutes=5)) -> dict | None:
    """The cycle that is going on (we are in its day zone) or, at night, the one before: the charge reached in its night
    zone, when the battery reached the floor in its day zone, and the grid import (at the day price) after that.
    soc_*: mean SOC per window stamped at its end; import_rows: (window_start_utc, max of grid_import_today), 15 min."""
    zone = ZoneInfo(tz)
    n_start, n_end = night_containing_or_before(now, tf, tz)
    ongoing = not (n_start <= now.astimezone(zone) < n_end)
    if not ongoing:                                        # tonight's charge is still going: look at the cycle before
        n_start, n_end = _at((n_start - timedelta(days=1)).date(), tf.night_start, zone), _at((n_end - timedelta(days=1)).date(), tf.night_end, zone)
    day_end = min(now, _at(n_end.date() if _minutes(tf.night_start) > _minutes(tf.night_end) else n_end.date() + timedelta(days=1), tf.night_start, zone))
    socs = [((t - step), v) for t, v in zip(soc_times, soc_values, strict=False) if v is not None]
    night = [v for t, v in socs if n_start <= t < n_end]
    if not night:
        return None
    ran_out = next((t for t, v in socs if n_end <= t < day_end and v <= floor + 1), None)
    bought = 0.0
    if ran_out is not None:
        for t, _d, _f, inc in counter_increments(((t, "grid_import_today", v) for t, v in import_rows), tz):
            local = t.astimezone(zone)
            if ran_out <= t < day_end and not in_window(local.hour * 60 + local.minute, tf.night_start, tf.night_end):
                bought += inc
    return {"date": n_end.astimezone(zone).date().isoformat(), "ongoing": ongoing,
            "charged_to": round(max(night)), "ran_out_at": ran_out.astimezone(zone).strftime("%H:%M") if ran_out else None,
            "bought_day_kwh": round(bought, 2), "bought_day_cost": round(bought * tf.day, 2)}


def schedule_soc(settings: dict | None, tf) -> int | None:
    """The SOC target of the first enabled Time-of-Use charge slot that starts in the night zone (any enabled charge
    slot otherwise); None when Time-of-Use is off or there is none."""
    if not isinstance(settings, dict) or not settings.get("time_of_use_mode"):
        return None
    slots = [s for s in (settings.get("tou") or {}).get("charge", []) if s.get("enabled") and s.get("start") != s.get("end")]
    night = [s for s in slots if in_window(_minutes(s["start"]), tf.night_start, tf.night_end) or s["start"] == tf.night_start]
    pick = (night or slots or [None])[0]
    return int(pick["soc"]) if pick and isinstance(pick.get("soc"), (int, float)) else None


# ---------------------------------------------------------------- battery runtime at the usual load
STEP = timedelta(minutes=15)
HORIZON = timedelta(hours=24)


def _round5(t: datetime) -> datetime:
    """To the nearest 5 minutes: a projection is not more exact than that."""
    s = round(t.timestamp() / 300) * 300
    return datetime.fromtimestamp(s, t.tzinfo)


def _busiest(minutes: list[int], profile: dict[int, float]) -> dict | None:
    """The first run of hours (in the order they come) within 10 % of the highest usual load, when the load varies
    by more than 15 % over the span; None for a flat profile or a span under an hour."""
    order = [h for i, h in enumerate(minutes) if i == 0 or h != minutes[i - 1]]
    if len(minutes) < 60 or len(order) < 2:
        return None
    vals = [profile.get(h, 0.0) for h in order]
    top = max(vals)
    if top <= 0 or top <= min(vals) * 1.15:
        return None
    first = next(i for i, v in enumerate(vals) if v >= top * 0.9)
    last = first
    while last + 1 < len(vals) and vals[last + 1] >= top * 0.9:
        last += 1
    return {"from": f"{order[first]:02d}:00", "to": f"{(order[last] + 1) % 24:02d}:00", "w": round(top)}


def runtime(now: datetime, tz: str, tf, *, soc: float, floor: float, capacity_kwh: float, profile: dict[int, float],
            schedule_soc: int | None = None) -> dict:
    """How long the battery lasts at the usual load of each hour, minute by minute, from now (or, during the night
    zone of a two-zone tariff, from its end at the charge it is heading for) until it reaches the floor, the next
    night zone starts, or 24 hours have passed. Returns the projected SOC every 15 minutes for the card's chart."""
    zone = ZoneInfo(tz)
    pct_per_wh = 100.0 / (capacity_kwh * 1000)
    start, start_soc, after_charge = now, soc, False
    night_start = None
    if two_zone(tf):
        n_start, n_end = night_containing_or_before(now, tf, tz)
        if n_start <= now.astimezone(zone) < n_end:        # charging time: the day starts at night_end
            start, after_charge = n_end, True
            start_soc = max(soc, schedule_soc) if schedule_soc is not None else soc
            n_start, n_end = n_start + timedelta(days=1), n_end + timedelta(days=1)
            n_start = _at(n_start.date(), tf.night_start, zone)
        else:
            n_start = _at(n_start.date() + timedelta(days=1), tf.night_start, zone)
        night_start = n_start
    end = min(night_start, start + HORIZON) if night_start else start + HORIZON
    points, level, t, out = [(start, start_soc)], start_soc, start, None
    while t < end and out is None:
        nxt = min(t + STEP, end)
        drop = 0.0
        m = t
        while m < nxt:
            w = profile.get(m.astimezone(zone).hour, 0.0)
            step = w / 60 * pct_per_wh
            if level - drop - step <= floor:
                out = m + timedelta(minutes=(level - drop - floor) / step) if step > 0 else m
                break
            drop += step
            m += timedelta(minutes=1)
        if out is not None:
            points.append((out, floor))
            break
        level -= drop
        t = nxt
        points.append((t, level))
    if start_soc <= floor:
        out = start
    span_end = out or end
    minutes = [(start + timedelta(minutes=i)).astimezone(zone).hour for i in range(max(1, int((span_end - start).total_seconds() // 60)))]
    loads = [profile.get(h, 0.0) for h in minutes]
    busiest = _busiest(minutes, profile)
    grid_after = None
    if out is not None and night_start is not None and out < night_start:
        kwh = need_kwh(profile, out, night_start, tz)
        grid_after = {"kwh": round(kwh, 2), "cost": round(kwh * tf.day, 2)}
    return {
        "now": round(now.timestamp()), "start": round(start.timestamp()), "after_charge": after_charge,
        "soc": round(soc), "start_soc": round(start_soc), "floor": round(floor), "capacity_kwh": round(capacity_kwh, 2),
        "points": [{"t": round(p.timestamp()), "soc": round(v, 1)} for p, v in points],
        "runs_out_at": round(_round5(out).timestamp()) if out is not None else None,
        "night_start": round(night_start.timestamp()) if night_start else None,
        "horizon_end": round(end.timestamp()),
        "soc_at_end": None if out is not None else round(level),
        "grid_after": grid_after,
        "usual_avg_w": round(sum(loads) / len(loads)) if loads else None,
        "busiest": busiest,
    }
