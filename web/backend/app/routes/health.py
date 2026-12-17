"""Settings → System → System health: one look at everything that runs by itself.

The poller reports on its own parts (the readings it took and missed, how fast the logger answers, the database's
writes, size and disk, the 1-minute task, Telegram, MQTT, the outage schedule, the solar forecast; poller/health.py).
This container adds the one thing only it can see: the backups the host made (backups.py). The answer is numbers and
states; what counts as fine is the page's business (web/frontend/src/lib/health.ts). When the poller does not answer
the route still does, with `poller: null`: that is exactly when the card is needed."""
from datetime import datetime

from fastapi import APIRouter

from ..backups import BackupBridge
from ..context import Context


def _time(text: str | None) -> datetime | None:
    try:
        t = datetime.fromisoformat((text or "").replace("Z", "+00:00"))
    except ValueError:
        return None
    return t if t.tzinfo else None


def backup_view(bridge: BackupBridge, managed_by: str, now: datetime) -> dict:
    """{managed_by, set_up, count, last_age_s, schedule, failed, copy_failed}: the newest archive's age, the daily
    backup's time, and why the last attempt (or its copy to the server) failed, if it did and nothing newer worked."""
    out = {"managed_by": managed_by or None, "set_up": False, "count": 0, "last_age_s": None, "schedule": None, "failed": None, "copy_failed": None}
    if managed_by:
        return out
    archives = bridge.list()
    newest = max((t for t in (_time(b["created"]) for b in archives) if t), default=None)
    out.update(set_up=bridge.ready(), count=len(archives), schedule=bridge.config()["schedule"],
               last_age_s=None if newest is None else round(max(0.0, (now - newest).total_seconds())))
    status = bridge.status()
    if status and status["state"] == "failed":
        finished = _time(status["finished"]) or _time(status["started"])
        if newest is None or finished is None or finished > newest:        # a backup made since (by hand, say) settles it
            out["failed"] = status["message"] or "The last backup failed."
    remote = bridge.remote()
    if remote and remote["last"] and remote["last"]["state"] == "failed":
        out["copy_failed"] = remote["last"]["message"] or "The last copy to the server failed."
    return out


def build(ctx: Context) -> APIRouter:
    r = APIRouter()
    s = ctx.s
    bridge = BackupBridge(s.update_dir, s.backup_dir)

    @r.get("/api/settings/system-health")
    async def api_system_health():
        ask = getattr(ctx.control, "system_health", None)
        status, body = await ctx.poller(ask) if ask is not None else (502, {"detail": "Poller unreachable"})
        ok = status == 200 and isinstance(body, dict)
        return {"poller": body if ok else None,
                "poller_error": None if ok else str((body or {}).get("detail") or "Poller unreachable")[:200],
                "backup": backup_view(bridge, s.updates_managed_by, ctx.now()),
                "version": s.solis_version or None}

    return r
