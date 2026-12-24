"""Night charging and battery runtime (read-only): the Overview's Battery savings, Night charge plan and Battery
runtime cards.

GET /api/night-charging reads the battery's daily counters, the SOC and the load from InfluxDB and the battery limits,
Time-of-Use slots and the next planned outage from the poller's caches; the arithmetic is in night.py. It is advice
only: nothing here, or in the cards, changes anything on the inverter."""
import asyncio
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import APIRouter

from .. import night, shaping
from ..context import Context

CACHE_S = 300
PAST_CACHE_S = 6 * 3600
RUNTIME_CACHE_S = 120
RECENT_DAYS = 15                  # cycles newer than this are read again every time; older ones are cached for hours


def _num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def build(ctx: Context) -> APIRouter:
    r = APIRouter()
    s, repo, call, poller, control, tariffs = ctx.s, ctx.repo, ctx.call, ctx.poller, ctx.control, ctx.tariffs
    cache: dict = {}

    async def cycles(t: datetime, today):
        """Every cycle since the first reading: the old ones from a cache, the last RECENT_DAYS read again."""
        cutoff_day = today - timedelta(days=RECENT_DAYS)
        cutoff, _ = shaping.local_range(cutoff_day, cutoff_day, s.tz)
        past = cache.get("past")
        if not past or past["cutoff"] != cutoff or (t - past["at"]).total_seconds() > PAST_CACHE_S:
            first = await call(repo.first_time)
            rows = await call(repo.window_max, list(night.COUNTERS), first - shaping.BASELINE, "15m", cutoff) if first and first < cutoff else []
            past = {"cutoff": cutoff, "at": t, "cycles": night.battery_cycles(rows, s.tz, tariffs.at)}
            cache["past"] = past
        rows = await call(repo.window_max, list(night.COUNTERS), cutoff - shaping.BASELINE, "15m")
        recent = night.battery_cycles(rows, s.tz, tariffs.at, since=cutoff)
        merged = {d: dict(c) for d, c in past["cycles"].items()}
        for d, c in recent.items():
            into = merged.setdefault(d, {k: 0.0 for k in c})
            for k, v in c.items():
                into[k] += v
        return merged

    async def battery(t: datetime) -> dict:
        """The battery's limits, charge and the usual load: what the plan and the runtime start from.
        `missing` names what is not known (capacity, poller, history); the rest is filled where it can be."""
        (sst, settings), (dst, info) = await asyncio.gather(poller(control.cached_settings), poller(control.devices))
        settings = settings if sst == 200 else None
        info = info if dst == 200 else None
        bat_s = (settings or {}).get("battery") or {}
        bat_i = (info or {}).get("battery") or {}
        capacity = _num(bat_i.get("capacity_kwh"))
        floor = _num(bat_s.get("overdischarge_soc")) or _num(bat_i.get("overdischarge_soc"))
        if settings and settings.get("reserve_mode") and _num(bat_s.get("backup_soc")):
            floor = max(floor or 0, bat_s["backup_soc"])
        out = {"settings": settings, "capacity": capacity, "floor": floor,
               "max_soc": _num(bat_s.get("max_charge_soc")) or _num(bat_i.get("max_charge_soc")) or 100, "missing": None}
        if not capacity or capacity <= 0:
            out["missing"] = "capacity" if info else "poller"
            return out
        if floor is None:
            out["missing"] = "poller"
            return out
        latest = await call(repo.latest)
        fields = latest[1] if latest else {}
        out["soc"] = _num(fields.get("battery_soc"))
        # in a power cut the battery stops at the backup floor instead, and the reserve is there to be used
        out["outage_floor"] = _num(((info or {}).get("backup") or {}).get("floor_pct")) if shaping.grid_lost(fields) else None
        prof = cache.get("profile")
        if not prof or (t - prof["at"]).total_seconds() > 900:
            times, series = await call(repo.history_between, ["total_load_power"], t - timedelta(days=night.LOAD_DAYS), t, "1h", "mean")
            prof = {"at": t, "profile": night.load_profile(times, series.get("total_load_power", []), s.tz)}
            cache["profile"] = prof
        out["profile"] = prof["profile"]
        if not out["profile"]:
            out["missing"] = "history"
        return out

    async def plan_part(t: datetime, tf) -> tuple[dict | None, dict | None, str | None]:
        b, (ost, outages) = await asyncio.gather(battery(t), poller(control.outages))
        if b["missing"]:
            return None, None, b["missing"]
        floor = b["floor"]
        outage = None
        nxt = (outages or {}).get("next") if ost == 200 else None
        if isinstance(nxt, dict) and nxt.get("start") and nxt.get("end"):
            try:
                outage = (datetime.fromisoformat(nxt["start"]), datetime.fromisoformat(nxt["end"]))
            except (TypeError, ValueError):
                outage = None
        p = night.plan(t, s.tz, tf, soc=b["soc"], floor=floor, max_soc=b["max_soc"], capacity_kwh=b["capacity"], profile=b["profile"],
                       schedule_soc=night.schedule_soc(b["settings"], tf), outage=outage)
        st, sv = await call(repo.history_between, ["battery_soc"], t - timedelta(days=2), t, "5m", "mean")
        imp = await call(repo.window_max, ["grid_import_today"], t - timedelta(days=2) - shaping.BASELINE, "15m")
        last = night.last_cycle(t, s.tz, tf, floor, st, sv.get("battery_soc", []), [(row[0], row[2]) for row in imp])
        return p, last, None

    @r.get("/api/battery-runtime")
    async def api_battery_runtime():
        """Until when the battery lasts at the usual load of each hour (and, with a two-zone tariff, until the next
        night zone), for the Battery runtime card. Read-only, like everything here."""
        t = ctx.now()
        hit = cache.get("runtime")
        if hit and (t - hit["at"]).total_seconds() < RUNTIME_CACHE_S:
            return hit["body"]
        tf = tariffs.at(t)
        b = await battery(t)
        if b["missing"] or b.get("soc") is None:
            body = {"available": False, "missing": b["missing"] or "history"}
        else:
            settings = b["settings"]
            sched = night.schedule_soc(settings, tf) if night.two_zone(tf) else None
            body = {"available": True, "missing": None, "currency": s.tariff_currency,
                    **night.runtime(t, s.tz, tf, soc=b["soc"], floor=b["outage_floor"] or b["floor"], capacity_kwh=b["capacity"],
                                    profile=b["profile"], schedule_soc=sched)}
        cache["runtime"] = {"at": t, "body": body}
        return body

    @r.get("/api/night-charging")
    async def api_night_charging():
        t = ctx.now()
        tf = tariffs.at(t)
        if not night.two_zone(tf):
            return {"configured": False, "tariff": ctx.tariff_view(tf)}
        if cache.get("body") and (t - cache["at"]).total_seconds() < CACHE_S and cache.get("tariff") == tf:
            return cache["body"]
        today = t.astimezone(ZoneInfo(s.tz)).date()
        all_cycles = await cycles(t, today)
        eta = night.efficiency({d: c for d, c in all_cycles.items() if d > today - timedelta(days=30)})
        p, last, missing = await plan_part(t, tf)
        body = {"configured": True, "tariff": ctx.tariff_view(tf), "today": today.isoformat(),
                "savings": night.savings(all_cycles, today, eta), "plan": p, "last": last, "plan_missing": missing}
        cache.update(at=t, body=body, tariff=tf)
        return body

    return r
