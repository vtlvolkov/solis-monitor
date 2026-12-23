"""The weekly Telegram report: last week (Monday to Sunday, local days) against the week before.

Pure: routes/report.py reads the data, the poller delivers the text (it alone knows the Telegram bot). The numbers come
from the same functions as the dashboard's cards (shaping, night), so the report and the page cannot disagree."""
import json
import logging
import os
import threading
from datetime import date, datetime, timedelta

log = logging.getLogger("solis-web")

DEFAULTS = {"enabled": False, "hour": 9}
LATE = timedelta(days=2)              # a server that was off on Monday morning still sends it, until Wednesday


class ReportError(ValueError):
    pass


# ---------------------------------------------------------------- when
def monday(d: date) -> date:
    return d - timedelta(days=d.weekday())


def week_dates(first: date) -> list[date]:
    return [first + timedelta(days=i) for i in range(7)]


def last_week(now: datetime) -> date:
    """The Monday of the last complete week. `now` is in the site's zone, here and below."""
    return monday(now.date()) - timedelta(days=7)


def _moment(now: datetime, hour: int) -> datetime:
    m = monday(now.date())
    return datetime(m.year, m.month, m.day, hour, tzinfo=now.tzinfo)


def due(cfg: dict, now: datetime) -> date | None:
    """The week to report on now (its Monday), or None: off, not time yet, too late, or already sent."""
    at, week = _moment(now, cfg["hour"]), last_week(now)
    if not cfg["enabled"] or not at <= now < at + LATE or (cfg.get("sent_for") or "") >= week.isoformat():
        return None
    return week


def next_at(cfg: dict, now: datetime) -> datetime | None:
    """When the next report goes out (in the past while one is due and being retried)."""
    if not cfg["enabled"]:
        return None
    at = _moment(now, cfg["hour"])
    waiting = now < at and (cfg.get("sent_for") or "") < last_week(now).isoformat()
    return at if waiting or due(cfg, now) else at + timedelta(days=7)


class ReportStore:
    """{enabled, hour, sent_for} in a small JSON file; sent_for = the Monday of the last week reported."""

    def __init__(self, path: str | None):
        self.path = path or None
        self.lock = threading.Lock()
        self.data = {**DEFAULTS, "sent_for": None}
        try:
            if self.path and os.path.exists(self.path):
                with open(self.path, encoding="utf-8") as f:
                    raw = json.load(f)
                self.data = {**self._clean(raw), "sent_for": raw.get("sent_for") if isinstance(raw.get("sent_for"), str) else None}
        except (OSError, ValueError) as exc:      # ReportError is a ValueError too
            log.warning("ignoring the saved weekly report settings %s: %s", self.path, exc)

    @staticmethod
    def _clean(raw) -> dict:
        if not isinstance(raw, dict) or not isinstance(raw.get("enabled"), bool):
            raise ReportError("body must be {enabled, hour}")
        hour = raw.get("hour")
        if type(hour) is not int or not 0 <= hour <= 23:
            raise ReportError("The hour must be from 0 to 23.")
        return {"enabled": raw["enabled"], "hour": hour}

    def get(self) -> dict:
        with self.lock:
            return dict(self.data)

    def _save(self, data: dict) -> None:
        if self.path:
            tmp = self.path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f)
            os.replace(tmp, self.path)
        self.data = data

    def set(self, raw, now: datetime) -> dict:
        """Turning it on after this Monday's hour waits for the next one instead of sending at once."""
        new = self._clean(raw)
        with self.lock:
            sent = self.data["sent_for"]
            if new["enabled"] and not self.data["enabled"] and now >= _moment(now, new["hour"]):
                sent = max(sent or "", last_week(now).isoformat())
            self._save({**new, "sent_for": sent})
        return self.get()

    def sent(self, week: date) -> None:
        with self.lock:
            self._save({**self.data, "sent_for": week.isoformat()})


# ---------------------------------------------------------------- the numbers of one week
def outage_sums(outages: list[dict], start: datetime, stop: datetime, now: datetime) -> dict:
    """Outages (shaping.pair_events) inside [start, stop), cut at its ends; `lowest` is the lowest battery at the end of one."""
    out = {"count": 0, "seconds": 0, "longest_s": 0, "lowest_soc": None}
    for o in outages:
        if not o.get("start"):
            continue
        a, b = datetime.fromisoformat(o["start"]), datetime.fromisoformat(o["end"]) if o.get("end") else now
        length = (min(b, stop) - max(a, start)).total_seconds()
        if length <= 0:
            continue
        out["count"] += 1
        out["seconds"] += round(length)
        out["longest_s"] = max(out["longest_s"], round(length))
        if o.get("soc_end") is not None and b <= stop:
            out["lowest_soc"] = o["soc_end"] if out["lowest_soc"] is None else min(out["lowest_soc"], o["soc_end"])
    return out


def schedule_sums(per_day: list[dict], dates: list[date]) -> dict:
    """The poller's schedule-vs-reality days (schedule_check.period) added up over the week."""
    keys = {d.isoformat() for d in dates}
    rows = [d for d in per_day if d.get("date") in keys]
    return {"days": len(rows), **{k: sum(int(d.get(k) or 0) for d in rows) for k in ("held", "late", "missed", "unplanned")}}


def week(first: date, energy: list[dict], outages: dict, zones: dict | None, saved: float | None, schedule: dict | None) -> dict:
    """energy: shaping.aggregate_dates for (at least) the week; zones: shaping.import_costs, None without a tariff."""
    dates = week_dates(first)
    keys = {d.isoformat() for d in dates}
    rows = [r for r in energy if r["date"] in keys]

    def total(field):
        vals = [r[field] for r in rows if r.get(field) is not None]
        return sum(vals) if vals else None
    return {"first": first, "days": sum(any(v is not None for k, v in r.items() if k != "date") for r in rows),
            "pv": total("pv_energy_today"), "load": total("load_consumption_today"),
            "import": total("grid_import_today"), "export": total("grid_export_today"),
            "cost": None if zones is None else sum(zones[d]["day_cost"] + zones[d]["night_cost"] for d in dates if d in zones),
            "saved": saved, "outages": outages, "schedule": schedule}


# ---------------------------------------------------------------- the message
def _duration(seconds: float) -> str:
    h, m = divmod(round(seconds / 60), 60)
    return f"{h} h {m} min" if h and m else f"{h} h" if h else f"{m} min"


def _kwh(v: float) -> str:
    return f"{v:.0f} kWh" if v >= 100 else f"{v:.1f} kWh"


def _change(now: float | None, before: float | None) -> str:
    """" (+12%)" against the week before; nothing when that was too small to compare with."""
    if now is None or before is None or before < 1:
        return ""
    pct = round((now / before - 1) * 100)
    return f" ({'+' if pct > 0 else '−' if pct < 0 else ''}{abs(pct)}%)"


def _range(first: date) -> str:
    last = first + timedelta(days=6)
    return f"{first.day}–{last.day} {last:%b}" if first.month == last.month else f"{first.day} {first:%b} – {last.day} {last:%b}"


def text(w: dict, before: dict, currency: str) -> str:
    """The message. Lines about something this site does not have (solar, a tariff, a schedule) are left out, and so is
    the comparison unless both weeks have readings on every day."""
    full = w["days"] == 7 and before["days"] == 7
    prev = before if full else {}
    lines = [f"📊 Week {_range(w['first'])}" + (", compared with the week before" if full else "")]
    if not w["days"]:
        return lines[0] + "\nNo readings were stored that week."
    o, p = w["outages"], before["outages"]
    if o["count"]:
        low = f", battery down to {round(o['lowest_soc'])}%" if o["lowest_soc"] is not None else ""
        line = (f"⚡ {o['count']} outage{'s' if o['count'] != 1 else ''}, {_duration(o['seconds'])} without grid"
                f" (longest {_duration(o['longest_s'])}{low})")
    else:
        line = "⚡ No outages"
    if full:
        line += f"; the week before {p['count']}, {_duration(p['seconds'])}" if p["count"] else "; none the week before"
    lines.append(line)
    s = w["schedule"]
    if s and s["held"] + s["late"] + s["missed"]:
        parts = [f"{s['held']} on time"] + [f"{s[k]} {name}" for k, name in (("late", "late"), ("missed", "did not come")) if s[k]]
        extra = f"; {s['unplanned']} unplanned" if s["unplanned"] else ""
        lines.append(f"📅 {s['held'] + s['late'] + s['missed']} planned: {', '.join(parts)}{extra}"
                     + (f" (a schedule applied on {s['days']} of 7 days)" if s["days"] < 7 else ""))
    if (w["pv"] or 0) >= 0.1 or (before["pv"] or 0) >= 0.1:
        lines.append(f"☀️ Solar {_kwh(w['pv'] or 0)}{_change(w['pv'], prev.get('pv'))}")
    if w["load"] is not None:
        lines.append(f"🏠 Used {_kwh(w['load'])}{_change(w['load'], prev.get('load'))}")
    if w["import"] is not None:
        cost = f", {w['cost']:.0f} {currency}{_change(w['cost'], prev.get('cost'))}" if w["cost"] is not None else ""
        lines.append(f"🔌 From the grid {_kwh(w['import'])}{_change(w['import'], prev.get('import'))}{cost}")
    if (w["export"] or 0) >= 0.1:
        lines.append(f"↗️ To the grid {_kwh(w['export'])}{_change(w['export'], prev.get('export'))}")
    if w["saved"] is not None and abs(w["saved"]) >= 0.5:
        lines.append(f"🌙 Night charging {'saved' if w['saved'] > 0 else 'cost'} {abs(w['saved']):.0f} {currency}"
                     + (f"; the week before {prev['saved']:.0f}" if prev.get("saved") is not None else ""))
    if w["days"] < 7:
        lines.append(f"ℹ️ Readings on {w['days']} of 7 days.")
    return "\n".join(lines)
