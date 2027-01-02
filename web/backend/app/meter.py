"""The supplier's grid meter: readings typed in by hand, and how they compare with what the inverter counted.

Pure functions and the small JSON file; routes/meter.py reads InfluxDB and calls them. The numbers never go to the
inverter. Day and night are the meter's two zone registers, `total` its sum register (or the only one a one-zone
meter has).

What the inverter counted between two readings comes from its daily import counter (0.1 kWh steps), split into the
tariff's zones window by window like the cost page. That counter restarts every midnight, so what was imported before
a midnight the poller missed is not in it; the lifetime counter (1 kWh steps) still knows, and the part it adds is
reported as `unsplit_kwh`, because nobody can say which zone it belongs to."""
import json
import logging
import os
import re
import secrets
import threading
from dataclasses import asdict, dataclass, replace
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from .night import two_zone
from .shaping import counter_increments, in_window

log = logging.getLogger("solis-web")

COUNTERS = ("grid_import_today", "grid_import_total")
LOOKBACK = timedelta(hours=12)        # how far before a reading to look for the counter's value at that moment
GAP = timedelta(hours=1)              # windows further apart than this: the poller was not reading
LIFETIME_SLACK_KWH = 1.5              # the lifetime counter moves in whole kWh, so less than this is only rounding
MIN_KWH_FOR_PRICE = 0.5
MAX_KWH = 99_999_999
MAX_READINGS = 2000
LOCAL_MINUTE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$")
REGISTERS = ("day", "night", "total")


class MeterError(ValueError):
    """A reading the user can fix: a missing number, a time in the future, two readings at the same minute."""


@dataclass(frozen=True)
class Reading:
    id: str
    at: datetime                      # UTC, whole minute
    day: float | None = None
    night: float | None = None
    total: float | None = None
    sent: str | None = None           # the local date it was marked as sent to the supplier

    @property
    def zones(self) -> bool:
        return self.day is not None and self.night is not None

    def as_dict(self) -> dict:
        return {**asdict(self), "at": self.at.isoformat()}


# ---------------------------------------------------------------- input
def parse_at(raw, tz: str, now: datetime) -> datetime:
    """When the meter was read: None = now, or the site's local time as YYYY-MM-DDTHH:MM. Never in the future."""
    if raw is None:
        return now.astimezone(timezone.utc).replace(second=0, microsecond=0)
    if not isinstance(raw, str) or not LOCAL_MINUTE.match(raw):
        raise MeterError("The time must be YYYY-MM-DDTHH:MM")
    try:
        at = datetime.fromisoformat(raw).replace(tzinfo=ZoneInfo(tz)).astimezone(timezone.utc)
    except (ValueError, OverflowError):
        raise MeterError("The time must be YYYY-MM-DDTHH:MM") from None
    if at > now:
        raise MeterError("The time of the reading is in the future")
    if at.year < 2000:
        raise MeterError("The time of the reading is too long ago")
    return at


def parse_values(body: dict) -> dict:
    """{day, night, total} as numbers or None: day and night together, or the total alone, or all three."""
    out = {}
    for k in REGISTERS:
        v = body.get(k)
        if v is not None and (isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 <= v <= MAX_KWH):
            raise MeterError("The numbers must be 0 or more")
        out[k] = None if v is None else round(float(v), 2)
    if (out["day"] is None) != (out["night"] is None):
        raise MeterError("Enter both the day and the night number")
    if out["day"] is None and out["total"] is None:
        raise MeterError("Enter the numbers from the meter")
    return out


class MeterStore:
    """The readings in time order, in memory and (if `path` is set) in a small JSON file."""

    def __init__(self, path: str | None):
        self.path = path or None
        self.lock = threading.Lock()
        self.readings: list[Reading] = self._load()

    def _load(self) -> list[Reading]:
        if not self.path or not os.path.exists(self.path):
            return []
        try:
            with open(self.path, encoding="utf-8") as f:
                raw = json.load(f)["readings"]
            out = [Reading(id=str(r["id"]), at=datetime.fromisoformat(r["at"]).astimezone(timezone.utc),
                           **parse_values(r), sent=r.get("sent")) for r in raw]
            return sorted(out, key=lambda r: r.at)
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
            # These numbers were typed in by hand and exist nowhere else: keep the file for a human to repair.
            log.error("meter readings %s are unreadable (%s): moved aside", self.path, exc)
            try:
                os.replace(self.path, self.path + ".corrupt")
            except OSError:
                pass
            return []

    def _write(self, readings: list[Reading]) -> None:
        if self.path:
            os.makedirs(os.path.dirname(self.path) or ".", exist_ok=True)
            tmp = self.path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"readings": [r.as_dict() for r in readings]}, f, indent=1)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path)
        self.readings = readings

    def all(self) -> list[Reading]:
        with self.lock:
            return list(self.readings)

    def before(self, at: datetime, skip: str | None = None) -> Reading | None:
        """The reading a new one at `at` is compared with; `skip` is the one being edited."""
        return next((r for r in reversed(self.all()) if r.at < at and r.id != skip), None)

    def _find(self, id_) -> Reading:
        found = next((r for r in self.readings if r.id == id_), None)
        if found is None:
            raise MeterError("This reading no longer exists")
        return found

    def save(self, at: datetime, values: dict, id_: str | None = None) -> Reading:
        """Add a reading, or change the one with `id_`. Other numbers than the ones sent are not sent yet."""
        with self.lock:
            old = self._find(id_) if id_ is not None else None
            if any(r.at == at and r is not old for r in self.readings):
                raise MeterError("There is already a reading at this time")
            if old is None and len(self.readings) >= MAX_READINGS:
                raise MeterError("Too many readings")
            new = Reading(id=old.id if old else secrets.token_hex(6), at=at, **values)
            if old and all(getattr(old, k) == values[k] for k in REGISTERS):
                new = replace(new, sent=old.sent)
            self._write(sorted([r for r in self.readings if r is not old] + [new], key=lambda r: r.at))
            return new

    def mark_sent(self, id_: str, sent: str | None) -> None:
        with self.lock:
            old = self._find(id_)
            self._write([replace(r, sent=sent) if r is old else r for r in self.readings])

    def delete(self, id_: str) -> None:
        with self.lock:
            old = self._find(id_)
            self._write([r for r in self.readings if r is not old])


# ---------------------------------------------------------------- what the inverter counted
def usage(rows, a: datetime, b: datetime, tz: str, tariff_at) -> dict | None:
    """rows: (window_start_utc, field, max of the counter) for COUNTERS, from LOOKBACK before `a` up to `b`.
    The import in [a, b) per tariff zone with its cost, or None when the inverter has nothing to compare with.
    `split` is False when a one-price tariff (or none) was in force for a part of the period."""
    zone = ZoneInfo(tz)
    today = sorted((r for r in rows if r[1] == "grid_import_today" and r[2] is not None and r[0] < b), key=lambda r: r[0])
    before = [r[0] for r in today if r[0] < a]
    inside = [r[0] for r in today if r[0] >= a]
    if not before or (not inside and b - a > GAP):
        return None

    missing, midnight_missed, last = timedelta(), False, before[-1]
    for t in [*inside, b]:
        if t - last > GAP:
            missing += t - max(last, a)
            midnight_missed |= t.astimezone(zone).date() != last.astimezone(zone).date()
        last = t

    kwh, cost = {"day": 0.0, "night": 0.0}, {"day": 0.0, "night": 0.0}
    split = two_zone(tariff_at(a))
    for t, _d, _f, inc in counter_increments(today, tz):
        if t < a:
            continue
        tf = tariff_at(t)
        two = two_zone(tf)
        split = split and two
        local = t.astimezone(zone)
        z = "night" if two and in_window(local.hour * 60 + local.minute, tf.night_start, tf.night_end) else "day"
        kwh[z] += inc
        cost[z] += inc * ((tf.night if z == "night" else tf.day) if tf else 0.0)

    counted, unsplit = kwh["day"] + kwh["night"], 0.0
    if midnight_missed:
        life = sorted((r for r in rows if r[1] == "grid_import_total" and r[2] is not None and r[0] < b), key=lambda r: r[0])
        start = [r[2] for r in life if r[0] < a]
        if start and life[-1][2] - start[-1] - counted > LIFETIME_SLACK_KWH:
            unsplit = life[-1][2] - start[-1] - counted
    return {"day": kwh["day"], "night": kwh["night"], "kwh": counted + unsplit, "split": split,
            "day_cost": cost["day"], "night_cost": cost["night"], "unsplit_kwh": unsplit,
            "missing_h": missing.total_seconds() / 3600}


def _price(kwh: float, cost: float, otherwise: float | None) -> float | None:
    """What a kWh cost on average in the period, so a price change half way is shared out as it really was."""
    return cost / kwh if kwh >= MIN_KWH_FOR_PRICE else otherwise


def _cost(prev: Reading, cur: Reading, used: dict | None, tf) -> float | None:
    if tf is None:
        return None
    u = used or {"day": 0.0, "night": 0.0, "day_cost": 0.0, "night_cost": 0.0, "split": False}
    if prev.zones and cur.zones and two_zone(tf) and (u["split"] or used is None):
        return ((cur.day - prev.day) * _price(u["day"], u["day_cost"], tf.day)
                + (cur.night - prev.night) * _price(u["night"], u["night_cost"], tf.night))
    average = _price(u["day"] + u["night"], u["day_cost"] + u["night_cost"], None if two_zone(tf) else tf.day)
    return None if average is None else _meter_kwh(prev, cur) * average


def _meter_kwh(prev: Reading, cur: Reading) -> float | None:
    if prev.zones and cur.zones:
        return cur.day - prev.day + cur.night - prev.night
    return cur.total - prev.total if prev.total is not None and cur.total is not None else None


def _round(v, n=2):
    return None if v is None else round(v, n)


def period(prev: Reading, cur: Reading, used: dict | None, tf) -> dict:
    """What the meter counted from `prev` to `cur`, next to what the inverter did (`used` from usage()).
    `reset` marks a number lower than before (a new meter): nothing can be compared then."""
    both = [k for k in REGISTERS if getattr(prev, k) is not None and getattr(cur, k) is not None]
    reset = any(getattr(cur, k) < getattr(prev, k) for k in both)
    zones = prev.zones and cur.zones
    kwh = None if reset else _meter_kwh(prev, cur)
    numbers = [getattr(r, k) for r in (prev, cur) for k in (("day", "night") if zones else ("total",))]
    step = 1.0 if all(n is None or float(n).is_integer() for n in numbers) else 0.1
    inverter = None
    if used:
        inverter = {"day": _round(used["day"]) if used["split"] else None, "night": _round(used["night"]) if used["split"] else None,
                    "kwh": _round(used["kwh"]), "unsplit_kwh": _round(used["unsplit_kwh"]), "missing_h": _round(used["missing_h"], 1),
                    "cost": _round(used["day_cost"] + used["night_cost"]) if tf and not used["unsplit_kwh"] else None}
    return {
        "from": prev.at.isoformat(), "reset": reset,
        "day": _round(cur.day - prev.day) if zones and not reset else None,
        "night": _round(cur.night - prev.night) if zones and not reset else None,
        "kwh": _round(kwh),
        "total_kwh": _round(cur.total - prev.total) if "total" in both and not reset else None,
        "rounding_kwh": step * (2 if zones else 1),       # how far apart whole-number readings can be on their own
        "cost": None if kwh is None else _round(_cost(prev, cur, used, tf)),
        "inverter": inverter,
    }


def expected(prev: Reading, used: dict | None) -> dict | None:
    """What the meter should show: the earlier reading plus what the inverter has counted since."""
    if not used:
        return None
    zones = prev.zones and used["split"]
    return {"day": _round(prev.day + used["day"]) if zones else None,
            "night": _round(prev.night + used["night"]) if zones else None,
            "total": _round(prev.total + used["kwh"]) if prev.total is not None else None}
