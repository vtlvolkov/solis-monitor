"""The Grid meter page: readings of the supplier's meter, compared with what the inverter counted.
Open to read like the cost page; adding, changing and deleting readings is behind the Settings login."""
import asyncio
import logging
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Query, Request
from fastapi.responses import JSONResponse

from .. import meter
from ..context import Context, InfluxUnavailable
from ..meter import MeterError, MeterStore

log = logging.getLogger("solis-web")

FRESH_S, SETTLED_S = 300, 86400       # how long a comparison is kept: one that ends about now, and an older one
KEYS = {"id", "at", "day", "night", "total"}


def build(ctx: Context):
    """The router, and the function the CSV export reuses."""
    r = APIRouter()
    s, now = ctx.s, ctx.now
    store = MeterStore(s.meter_file)
    cache: dict = {}
    slots = asyncio.Semaphore(4)                            # a long history must not flood the database

    async def used(a: datetime, b: datetime) -> dict | None:
        """What the inverter counted between two moments (meter.usage), cached. Raises InfluxUnavailable."""
        t = now()
        key = (a, b, tuple(ctx.tariffs.versions))
        hit = cache.get(key)
        if hit and (t - hit[0]).total_seconds() < (SETTLED_S if t - b > timedelta(days=2) else FRESH_S):
            return hit[1]
        fields = list(meter.COUNTERS)
        async with slots:
            if b - a < meter.LOOKBACK:                      # one query long enough for the 1-minute aggregates, which are kept for good
                rows = await ctx.call(ctx.repo.window_max, fields, a - meter.LOOKBACK, "1m", b)
            else:
                rows = await ctx.call(ctx.repo.window_max, fields, a - meter.LOOKBACK, "15m", a)
                # the query's first window starts at `a`; make sure it is never taken for one before the reading
                rows = rows + [(max(w, a), f, v) for w, f, v in await ctx.call(ctx.repo.window_max, fields, a, "15m", b)]
        result = meter.usage(rows, a, b, s.tz, ctx.tariffs.at)
        if len(cache) > 3000:
            cache.clear()
        cache[key] = (t, result)
        return result

    async def view(limit: int = 0) -> dict:
        readings = store.all()
        down = False

        async def safe(a, b):
            nonlocal down
            try:
                return await used(a, b)
            except InfluxUnavailable:                       # the readings themselves do not need the database
                down = True
                return None

        pairs = list(zip([None, *readings], readings, strict=False))[-limit if limit else 0:]
        uses = await asyncio.gather(*(safe(p.at, c.at) if p else asyncio.sleep(0) for p, c in pairs))
        out = [{**c.as_dict(), "period": meter.period(p, c, u, ctx.tariffs.at(c.at)) if p else None}
               for (p, c), u in zip(pairs, uses, strict=True)]
        t = now().replace(second=0, microsecond=0)
        expect = None
        if readings:
            # to the last five minutes, so that the answer can be cached
            last, until = readings[-1], t - timedelta(minutes=t.minute % 5)
            expect = (meter.expected(last, await safe(last.at, until)) if until > last.at
                      else {k: getattr(last, k) for k in meter.REGISTERS})
        tf = ctx.tariffs.at(t)
        return {"tz": s.tz, "currency": s.tariff_currency, "zones": meter.two_zone(tf), "count": len(readings),
                "readings": out[::-1], "now": expect, "database": not down, "web": ctx.web_can_change()}

    def parse(body) -> tuple[datetime, dict, str | None]:
        if not isinstance(body, dict) or set(body) - KEYS:
            raise MeterError("body must be {id, at, day, night, total}")
        id_ = body.get("id")
        if id_ is not None and not isinstance(id_, str):
            raise MeterError("id must be text")
        return meter.parse_at(body.get("at"), s.tz, now()), meter.parse_values(body), id_

    async def change(request: Request, what):
        """Run `what(body)` for a POST that passed the usual checks; its errors become answers."""
        if (refused := ctx.refuse_write(request)) is not None:
            return refused
        body, bad = await ctx.json_body(request)
        if bad is not None:
            return bad
        try:
            return await what(body)
        except MeterError as exc:
            return JSONResponse({"detail": str(exc)}, status_code=400)
        except OSError as exc:
            log.warning("could not save the meter readings: %s", exc)
            return JSONResponse({"detail": "Could not save the reading on the server."}, status_code=500)

    @r.get("/api/meter")
    async def api_meter(limit: int = Query(0, ge=0, le=meter.MAX_READINGS)):
        """The readings, newest first, each with the period since the one before; `now` is what the meter should
        show at this moment. `limit=1` (the Overview card) asks for the newest only."""
        return await view(limit)

    @r.get("/api/settings/meter")
    async def api_meter_login():
        """Behind the Settings login: the page asks for it before the first change, so the browser prompts."""
        return ctx.web_can_change()

    @r.post("/api/settings/meter/check")
    async def api_meter_check(request: Request):
        """The comparison a reading would give, without saving it."""
        async def what(body):
            at, values, id_ = parse(body)
            cur = meter.Reading(id=id_ or "", at=at, **values)
            prev = store.before(at, id_)
            if prev is None:
                return {"reading": cur.as_dict(), "previous": None, "period": None, "expected": None}
            try:
                u = await used(prev.at, at)
            except InfluxUnavailable:
                u = None
            return {"reading": cur.as_dict(), "previous": prev.as_dict(),
                    "period": meter.period(prev, cur, u, ctx.tariffs.at(at)), "expected": meter.expected(prev, u)}
        return await change(request, what)

    @r.post("/api/settings/meter")
    async def api_meter_save(request: Request):
        async def what(body):
            at, values, id_ = parse(body)
            saved = await asyncio.to_thread(store.save, at, values, id_)
            log.warning("grid meter reading %s: %s", "changed" if id_ else "added", saved.as_dict())
            return await view()
        return await change(request, what)

    @r.post("/api/settings/meter/sent")
    async def api_meter_sent(request: Request):
        """{id, sent: bool}: the reading was given to the supplier (today), or was not after all."""
        async def what(body):
            if not isinstance(body, dict) or set(body) != {"id", "sent"} or not isinstance(body["sent"], bool):
                raise MeterError("body must be {id, sent}")
            day = now().astimezone(ZoneInfo(s.tz)).date().isoformat()
            await asyncio.to_thread(store.mark_sent, body["id"], day if body["sent"] else None)
            return await view()
        return await change(request, what)

    @r.post("/api/settings/meter/delete")
    async def api_meter_delete(request: Request):
        async def what(body):
            if not isinstance(body, dict) or set(body) != {"id"}:
                raise MeterError("body must be {id}")
            await asyncio.to_thread(store.delete, body["id"])
            log.warning("grid meter reading deleted: %s", body["id"])
            return await view()
        return await change(request, what)

    return r, view
