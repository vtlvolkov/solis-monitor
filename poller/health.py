"""
System health for Settings → System: how the things that run by themselves are doing.

The poll loop counts its readings (answered or failed) per minute for the last day, the Modbus session times every
request the logger answered, and the loop reports each InfluxDB write (a failed write is otherwise only a log line).
`Database` asks InfluxDB how much disk it uses: its own /metrics, `storage_shard_disk_size` summed over the shards
(data files and write-ahead log; checked against InfluxDB 2.7.12), and `disk` says what is left on the disk that holds
the app's data. `report()` puts these next to what the other background workers already know about themselves (the
1-minute task, Telegram, MQTT, the outage schedule, the solar forecast).

Nothing here talks to the inverter, and nothing here decides what is good or bad: the page does
(web/frontend/src/lib/health.ts), so this module only reports numbers.
"""
import logging
import shutil
import threading
import time
import urllib.request
from collections import deque
from datetime import datetime, timezone

log = logging.getLogger("solis-poller")

DAY_MIN = 24 * 60
SIZE_METRIC = "storage_shard_disk_size{"


class PollStats:
    """Counts per minute, kept for a day: [readings answered, readings failed, database writes failed]."""

    def __init__(self, clock=time.time, samples: int = 600):
        self.clock = clock
        self.started = clock()
        self.minutes: dict[int, list[int]] = {}
        self.times: deque[float] = deque(maxlen=samples)     # seconds each of the last Modbus requests took
        self.write_failing = False                            # the latest write failed
        self.write_error: str | None = None                   # the last failure, kept after the writes work again
        self.write_error_at: float | None = None
        self.lock = threading.Lock()

    def _minute(self) -> list[int]:
        m = int(self.clock() // 60)
        row = self.minutes.get(m)
        if row is None:
            row = self.minutes[m] = [0, 0, 0]
            if len(self.minutes) > DAY_MIN + 10:               # also drops minutes "ahead" after the clock was set back
                self.minutes = {k: v for k, v in self.minutes.items() if m - DAY_MIN < k <= m}
        return row

    def poll(self, ok: bool) -> None:
        with self.lock:
            self._minute()[0 if ok else 1] += 1

    def request(self, seconds: float) -> None:
        """One Modbus request the logger answered (Inverter.session times it; a timeout is a failed reading instead)."""
        with self.lock:
            self.times.append(seconds)

    def write(self, error=None) -> None:
        """The poll loop wrote its point to InfluxDB, or could not (`error`)."""
        with self.lock:
            self.write_failing = error is not None
            if error is not None:
                self._minute()[2] += 1
                self.write_error, self.write_error_at = str(error).splitlines()[0][:200] if str(error) else type(error).__name__, self.clock()

    def summary(self) -> dict:
        with self.lock:
            now = self.clock()
            m = int(now // 60)

            def over(minutes):
                rows = [v for k, v in self.minutes.items() if m - minutes < k <= m]
                return [sum(r[i] for r in rows) for i in range(3)]
            hour, day = over(60), over(DAY_MIN)
            times = sorted(self.times)
            response = None
            if times:
                def at(q):
                    return round(times[min(len(times) - 1, int(q * len(times)))] * 1000)
                response = {"median": at(0.5), "p95": at(0.95), "max": round(times[-1] * 1000), "samples": len(times)}
            return {"uptime_s": round(max(0.0, now - self.started)),
                    "polls": {"hour": {"ok": hour[0], "failed": hour[1]}, "day": {"ok": day[0], "failed": day[1]}},
                    "response_ms": response,
                    "writes": {"failing": self.write_failing, "failed_hour": hour[2], "failed_day": day[2], "error": self.write_error,
                               "error_age_s": None if self.write_error_at is None else round(max(0.0, now - self.write_error_at))}}


def parse_size(metrics: str) -> int | None:
    """Bytes on disk from InfluxDB's /metrics text: every shard's storage_shard_disk_size, summed. None = not there."""
    total, seen = 0.0, False
    for line in metrics.splitlines():
        if line.startswith(SIZE_METRIC):
            try:
                total += float(line.rsplit(" ", 1)[1])
                seen = True
            except (ValueError, IndexError):
                continue
    return int(total) if seen else None


class Database:
    """How much disk InfluxDB uses, as of the last refresh() (None before it, or when InfluxDB would not say)."""

    def __init__(self, url: str, fetch=None):
        self.url = url.rstrip("/") + "/metrics"
        self.fetch = fetch or self._fetch
        self.size: int | None = None

    def _fetch(self) -> str:
        with urllib.request.urlopen(self.url, timeout=10) as r:
            return r.read().decode("utf-8", "replace")

    def size_bytes(self) -> int | None:
        return self.size

    def refresh(self) -> None:
        try:
            self.size = parse_size(self.fetch())
        except Exception as exc:                    # metrics disabled, the database restarting ...
            log.debug("health: could not read the database size: %s", exc)
            self.size = None


def run_in_background(stop: threading.Event, database: Database, downsampler, first_delay_s: float = 20) -> threading.Thread:
    """Keeps what InfluxDB has to be asked for fresh, so report() only reads memory: the task's state every minute,
    the size on disk (a few hundred kB of /metrics text) every five. The first round waits for the task to be set up."""
    def work():
        n = 0
        if stop.wait(first_delay_s):
            return
        while True:
            downsampler.refresh_task_state()
            if n % 5 == 0:
                database.refresh()
            n += 1
            if stop.wait(60):
                return
    t = threading.Thread(target=work, daemon=True, name="health")
    t.start()
    return t


def disk(path: str) -> dict | None:
    """Free and total bytes of the disk that holds `path` (the poller's data volume: with Docker's volumes, and on
    Umbrel, the database is on the same disk)."""
    try:
        u = shutil.disk_usage(path)
    except OSError:
        return None
    return {"free_bytes": u.free, "total_bytes": u.total}


def _age(iso: str | None, now: float) -> float | None:
    if not iso:
        return None
    try:
        t = datetime.fromisoformat(iso)
    except ValueError:
        return None
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    return round(max(0.0, now - t.timestamp()))


def report(ctl, clock=time.time, data_dir: str = "/data") -> dict:
    """Everything the System health card shows, from what the poller's parts know about themselves. `ctl` is the
    control.Controller that poller.main wired up; a part that is not there yet is reported as None."""
    now = clock()
    stats = ctl.poll_stats.summary() if ctl.poll_stats else {}
    address = ctl.addresses.value() if ctl.addresses else {"host": ""}
    link = ctl.poll_status.info(ctl.poll_interval) if ctl.poll_status else {}
    out = {
        "uptime_s": stats.get("uptime_s"),
        "inverter": {"configured": bool(address["host"]), "connected": bool(link.get("connected")), "last_ok_age_s": link.get("last_ok_age_s"),
                     "error": link.get("error"), "interval_s": ctl.poll_interval, "polls": stats.get("polls"), "response_ms": stats.get("response_ms")},
        "database": {"writes": stats.get("writes"), "size_bytes": ctl.database.size_bytes() if ctl.database else None, "disk": disk(data_dir)},
        "task": ctl.downsampler.task_state() if ctl.downsampler else None,
        "telegram": ctl.telegram.status() if ctl.telegram else None,
        "mqtt": None, "outages": None, "forecast": None,
    }
    if ctl.mqtt:
        s = ctl.mqtt.status()
        out["mqtt"] = {"state": s["state"], "error": s["error"], "last_publish_age_s": s["last_publish_age_s"]}
    if ctl.outages:
        w = ctl.outages
        out["outages"] = {"configured": w.store.configured(), "error": w.last_error, "warning": w.warning,
                          "fetched_age_s": _age((w.store.schedule or {}).get("fetched_at"), now)}
    if ctl.forecast:
        f = ctl.forecast
        out["forecast"] = {"configured": f.store.configured(), "error": f.last_error, "fetched_age_s": _age(f.store.data.get("fetched_at"), now)}
    return out
