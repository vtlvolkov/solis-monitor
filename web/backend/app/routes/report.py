"""The weekly Telegram report (Settings -> General): its settings, a preview, "Send now", and the background task that
sends it on Monday. report.py does the arithmetic and the text; the poller delivers it (POST /report there)."""
import asyncio
import logging
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from .. import night, report, shaping
from ..context import Context
from ..validation import ENERGY_FIELDS

log = logging.getLogger("solis-web")

CHECK_EVERY_S = 60
RETRY_AFTER = timedelta(minutes=15)
MAX_TRIES = 6                         # then this week's report is given up: never a stream of repeats


class WeeklyReport:
    def __init__(self, ctx: Context):
        self.ctx, self.store = ctx, report.ReportStore(ctx.s.report_file)
        self.tries: tuple[date | None, int, datetime | None] = (None, 0, None)     # (week, failed tries, last one)

    def local_now(self) -> datetime:
        return self.ctx.now().astimezone(ZoneInfo(self.ctx.s.tz))

    async def build(self, first: date) -> str:
        """The message for the week starting on `first`."""
        ctx, s, now = self.ctx, self.ctx.s, self.ctx.now()
        prev = first - timedelta(days=7)
        dates = report.week_dates(prev) + report.week_dates(first)
        start, stop = shaping.local_range(dates[0], dates[-1], s.tz)
        tariff = ctx.tariffs.at(stop - timedelta(minutes=15))
        rows = await ctx.call(ctx.repo.window_max, list(ENERGY_FIELDS), start - shaping.BASELINE, "15m", stop)
        energy = shaping.aggregate_dates(rows, ENERGY_FIELDS, dates, s.tz)
        zones = shaping.import_costs([(r[0], r[2]) for r in rows if r[1] == "grid_import_today"], s.tz, ctx.tariffs.at) if tariff else None
        outages = shaping.pair_events(await ctx.call(ctx.repo.events, (now - start).days + 31), now)["outages"]
        saved = await self._saved(stop, now) if night.two_zone(tariff) else None
        per_day = await self._schedule()

        def one(monday: date) -> dict:
            days = report.week_dates(monday)
            return report.week(monday, energy, report.outage_sums(outages, *shaping.local_range(days[0], days[-1], s.tz), now), zones,
                               None if saved is None else sum(saved.get(d, 0.0) for d in days),
                               None if per_day is None else report.schedule_sums(per_day, days))
        return report.text(one(first), one(prev), s.tariff_currency)

    async def _saved(self, stop: datetime, now: datetime) -> dict[date, float]:
        """What night charging saved per cycle, with the round-trip efficiency of the 30 days up to the week's end.
        Read a day further: a cycle's day zone may end after midnight."""
        since = stop - timedelta(days=30)
        rows = await self.ctx.call(self.ctx.repo.window_max, list(night.COUNTERS), since - shaping.BASELINE, "15m", min(now, stop + timedelta(days=1)))
        cycles = night.battery_cycles(rows, self.ctx.s.tz, self.ctx.tariffs.at, since=since)
        eta = night.efficiency(cycles)
        return {d: night.cycle_saving(c, eta)["saved"] for d, c in cycles.items()}

    async def _schedule(self) -> list[dict] | None:
        status, body = await self.ctx.poller(self.ctx.control.outage_check, 30)
        return body.get("per_day") or [] if status == 200 and body.get("configured") else None

    async def send(self, week: date) -> tuple[int, dict]:
        return await self.ctx.poller(self.ctx.control.send_report, await self.build(week))

    async def tick(self) -> bool:
        """Send the report if it is due. A failure is tried again every 15 minutes, a few times."""
        now = self.local_now()
        week = report.due(self.store.get(), now)
        if week is None:
            return False
        tried, n, last = self.tries
        if tried != week:
            n, last = 0, None
        if n >= MAX_TRIES or (last is not None and now - last < RETRY_AFTER):
            return False
        try:
            status, body = await self.send(week)
            problem = None if status == 200 else body.get("detail")
        except Exception as exc:                       # InfluxDB down: later
            status, problem = 0, str(exc)
        if status == 200:
            self.store.sent(week)
            log.info("weekly report for the week of %s sent", week)
            return True
        self.tries = (week, n + 1, now)
        log.warning("weekly report not sent (%d/%d): %s", n + 1, MAX_TRIES, problem)
        return False

    async def run(self) -> None:
        while True:
            await asyncio.sleep(CHECK_EVERY_S)
            try:
                await self.tick()
            except Exception as exc:
                log.warning("weekly report: %s", exc)


def build(ctx: Context) -> tuple[APIRouter, WeeklyReport]:
    r = APIRouter()
    weekly = WeeklyReport(ctx)

    async def view() -> dict:
        cfg, now = weekly.store.get(), weekly.local_now()
        status, health = await ctx.poller(ctx.control.system_health)
        at = report.next_at(cfg, now)
        return {"enabled": cfg["enabled"], "hour": cfg["hour"], "next_at": at.isoformat() if at else None,
                "telegram": bool((health.get("telegram") or {}).get("enabled")) if status == 200 else None, "web": ctx.web_can_change()}

    @r.get("/api/settings/weekly-report")
    async def api_report():
        return await view()

    @r.get("/api/settings/weekly-report/preview")
    async def api_report_preview():
        """Last week's message as it would be sent."""
        return {"text": await weekly.build(report.last_week(weekly.local_now()))}

    @r.post("/api/settings/weekly-report")
    async def api_report_change(request: Request):
        """{enabled, hour}: every Monday at that hour, about the week before."""
        if (refused := ctx.refuse_write(request)) is not None:
            return refused
        body, bad = await ctx.json_body(request)
        if bad is not None:
            return bad
        if not isinstance(body, dict) or set(body) != {"enabled", "hour"}:
            return JSONResponse({"detail": "body must be {enabled, hour}"}, status_code=400)
        try:
            saved = weekly.store.set(body, weekly.local_now())
        except report.ReportError as exc:
            return JSONResponse({"detail": str(exc)}, status_code=400)
        log.warning("weekly report: %s", f"on, Mondays at {saved['hour']}:00" if saved["enabled"] else "off")
        return await view()

    @r.post("/api/settings/weekly-report/send")
    async def api_report_send(request: Request):
        """Send last week's report now (also while it is off): to see it in Telegram."""
        if (refused := ctx.refuse_write(request)) is not None:
            return refused
        status, body = await weekly.send(report.last_week(weekly.local_now()))
        return JSONResponse(body, status_code=status)

    return r, weekly
