"""Schedule vs reality: how well the published outage schedule matched the grid outages the poller recorded.

The schedule is only ever fetched for today and tomorrow, so `ScheduleHistory` keeps each day's planned slots as they
stood when the day began (the last copy fetched before its local midnight, or the first one seen that day when it was
published later or the poller was off), for `KEEP_DAYS`. A change made during the day therefore counts as the schedule
not holding. `compare()` matches those planned outages with the recorded ones (measurement `solis_event`, kind
`outage`), and its `overrun_min` lets the battery verdict plan for the power coming back as late as it usually does.
"""
from __future__ import annotations

import json
import logging
import os
import statistics
import threading
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

log = logging.getLogger("solis.schedule")

KEEP_DAYS = 90
TOLERANCE_S = 30 * 60          # "held": the power went off within 30 minutes of the planned start
MIN_MATCHES = 5                # finished matched outages before the verdict allows for the usual overrun
MAX_EXTRA_MIN = 180            # never plan for more than three hours past the planned end
SHOW_DAYS = 7


# ---------------------------------------------------------------- what is kept in /data
class ScheduleHistory:
    """{"source", "group", "days": {"YYYY-MM-DD": {"status", "slots": [{start, end, type}], "final"}}} in outage-history.json.
    A day is `final` once a copy of it was seen after its midnight: later fetches leave it alone."""

    NAME = "outage-history.json"

    def __init__(self, directory: str | None):
        self.dir = directory or None
        self.lock = threading.Lock()
        self.data = self._read()

    def _read(self) -> dict:
        if not self.dir:
            return {"source": None, "group": None, "days": {}}
        try:
            with open(os.path.join(self.dir, self.NAME)) as f:
                data = json.load(f)
            if isinstance(data, dict) and isinstance(data.get("days"), dict):
                return data
        except (OSError, ValueError):
            pass
        return {"source": None, "group": None, "days": {}}

    def _write(self) -> None:
        if not self.dir:
            return
        os.makedirs(self.dir, exist_ok=True)
        tmp = os.path.join(self.dir, f".{self.NAME}.tmp")
        with open(tmp, "w") as f:
            json.dump(self.data, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, os.path.join(self.dir, self.NAME))

    def days(self, source: str | None, group: str | None) -> dict[str, dict]:
        """The kept days of this source and group (another group's history says nothing about this one)."""
        with self.lock:
            if self.data.get("source") != source or self.data.get("group") != group:
                return {}
            return dict(self.data["days"])

    def record(self, source: str, group: str, days: list[dict], now: datetime) -> None:
        """Note a freshly fetched schedule (outages.parse_group / parse_mirror days). `now` is in the site's zone."""
        with self.lock:
            if self.data.get("source") != source or self.data.get("group") != group:
                self.data = {"source": source, "group": group, "days": {}}
            kept, changed = self.data["days"], False
            for day in days:
                d = _local_date(day.get("date"), now.tzinfo)
                if d is None:
                    continue
                key = d.isoformat()
                started = d <= now.date()
                old = kept.get(key)
                if old is not None and old.get("final"):
                    continue                                   # as it stood when the day began: never rewritten
                if old is not None and started:
                    kept[key] = {**old, "final": True}         # the copy from before midnight stands
                    changed = True
                    continue
                if day.get("status") not in ("ScheduleApplies", "EmergencyShutdowns"):
                    continue                                   # nothing published yet: wait for it
                entry = {"status": day["status"], "final": started,
                         "slots": [{"start": s["start"], "end": s["end"], "type": s.get("type", "Definite")} for s in day.get("slots") or []]}
                if old != entry:
                    kept[key] = entry
                    changed = True
            oldest = (now.date() - timedelta(days=KEEP_DAYS)).isoformat()
            for key in [k for k in kept if k < oldest]:
                del kept[key]
                changed = True
            if changed:
                self._write()


def _local_date(value, zone) -> date | None:
    if not isinstance(value, str):
        return None
    try:
        dt = datetime.fromisoformat(value)
    except ValueError:
        return None
    if dt.tzinfo is None:                                      # a bare date: already the site's local day
        return dt.date()
    return dt.astimezone(zone).date()


# ---------------------------------------------------------------- matching
def planned_intervals(days: dict[str, dict], tz: str, kinds=("Definite",)) -> list[tuple[datetime, datetime]]:
    """The kept days' planned outages as (start, end) in the site's zone; touching slots merged, also across midnight."""
    zone, out = ZoneInfo(tz), []
    for key in sorted(days):
        day = days[key]
        if day.get("status") != "ScheduleApplies":
            continue
        d = date.fromisoformat(key)
        midnight = datetime(d.year, d.month, d.day, tzinfo=zone)
        for s in sorted(day.get("slots") or [], key=lambda x: x["start"]):
            if s.get("type", "Definite") not in kinds:
                continue
            a, b = midnight + timedelta(minutes=s["start"]), midnight + timedelta(minutes=s["end"])
            if out and out[-1][1] >= a:
                out[-1] = (out[-1][0], max(out[-1][1], b))
            else:
                out.append((a, b))
    return out


def outage_events(rows: list[dict]) -> list[tuple[datetime, datetime | None]]:
    """rows: solis_event points of kind outage (time, state), oldest first -> (start, end or None while ongoing).
    A repeated start (a restart mid-outage) keeps the first one; an end without a start is dropped."""
    out, start = [], None
    for r in rows:
        if r.get("state") == "start":
            start = start or r["time"]
        elif r.get("state") == "end" and start is not None:
            out.append((start, r["time"]))
            start = None
    if start is not None:
        out.append((start, None))
    return out


def _overlaps(a0, a1, b0, b1) -> bool:
    return a0 < b1 and b0 < a1


def compare(days: dict[str, dict], outages: list[tuple[datetime, datetime | None]], now: datetime, tz: str) -> dict:
    """The card's numbers: planned outages that are over, how many held (an outage began within 30 minutes of the
    planned start), missed ones, unplanned outages (on a kept day, touching no planned or possible slot), the median
    start delay and overrun (when the power came back against the planned end), and the last days for the strip."""
    zone = ZoneInfo(tz)
    now = now.astimezone(zone)
    kept = {k: v for k, v in days.items() if date.fromisoformat(k) <= now.date()}
    base = {"since": min(kept) if kept else None, "days_counted": sum(1 for v in kept.values() if v.get("status") == "ScheduleApplies"),
            "planned": 0, "held": 0, "missed": 0, "unplanned": 0, "unplanned_s": 0,
            "start_delay_min": None, "overrun_min": None, "matched": 0, "verdict_extra_min": None, "days": []}
    if not kept:
        return base
    actual = [(a.astimezone(zone), (b or now).astimezone(zone), b is None) for a, b in outages]
    planned = planned_intervals(kept, tz)
    possible = planned_intervals(kept, tz, kinds=("Possible",))
    tol = timedelta(seconds=TOLERANCE_S)
    delays, overruns = [], []
    for p0, p1 in planned:
        if p1 > now:
            continue                                           # not over yet
        near = [x for x in actual if _overlaps(x[0], x[1], p0 - tol, p1)]
        base["planned"] += 1
        if not near:
            base["missed"] += 1
            continue
        a0, a1, ongoing = min(near, key=lambda x: abs((x[0] - p0).total_seconds()))
        delay = (a0 - p0).total_seconds()
        if abs(delay) <= TOLERANCE_S:
            base["held"] += 1
        delays.append(delay)
        if not ongoing:
            overruns.append((a1 - p1).total_seconds())
    covered = {date.fromisoformat(k) for k, v in kept.items() if v.get("status") == "ScheduleApplies"}
    allowed = planned + possible
    for a0, a1, _ in actual:
        if a0.date() not in covered or a1 <= a0:
            continue
        if any(_overlaps(a0, a1, p0 - tol, p1 + tol) for p0, p1 in allowed):
            continue
        base["unplanned"] += 1
        base["unplanned_s"] += round((a1 - a0).total_seconds())
    if delays:
        base["start_delay_min"] = round(statistics.median(delays) / 60)
    if overruns:
        base["overrun_min"] = round(statistics.median(overruns) / 60)
        base["matched"] = len(overruns)
        if len(overruns) >= MIN_MATCHES and base["overrun_min"] > 0:
            base["verdict_extra_min"] = min(MAX_EXTRA_MIN, base["overrun_min"])
    for back in range(SHOW_DAYS):
        d = now.date() - timedelta(days=back)
        if d.isoformat() not in kept:
            continue
        midnight = datetime(d.year, d.month, d.day, tzinfo=zone)
        nxt = midnight + timedelta(days=1)
        base["days"].append({"date": d.isoformat(),
                             "planned": _clip(planned, midnight, nxt),
                             "actual": _clip([(a, b) for a, b, _ in actual], midnight, min(nxt, now))})
    return base


def _clip(spans, midnight: datetime, stop: datetime) -> list[dict]:
    """Spans as minutes from this local midnight, cut to [midnight, stop)."""
    out = []
    for a, b in spans:
        a, b = max(a, midnight), min(b, stop)
        if b > a:
            out.append({"start": round((a - midnight).total_seconds() / 60), "end": round((b - midnight).total_seconds() / 60)})
    return out


def events_flux(bucket: str, days: int = KEEP_DAYS + 2) -> str:
    """Grid outage starts and ends over the kept history, oldest first."""
    assert isinstance(days, int)
    return (f'from(bucket: "{bucket}") |> range(start: -{days}d) '
            f'|> filter(fn: (r) => r._measurement == "solis_event" and r.kind == "outage" and r._field == "state") '
            f'|> group() |> sort(columns: ["_time"])')
