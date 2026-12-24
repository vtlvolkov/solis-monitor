"""
Telegram alerts from the poller: grid outage start/end, battery levels during an outage,
inverter/BMS alarms, and the inverter becoming unreachable.

Uses the Bot API's sendMessage only, so it can share a bot that another program (e.g. Hermes)
reads updates from. Messages are queued and sent from a background thread so a slow or
unreachable Telegram never delays polling.

    TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID   both required; alerts are off without them
    ALERT_SOC_LEVELS=50,30,20               battery levels reported during an outage
    ALERT_OFFLINE_MIN=5                     minutes of failed polls before "inverter unreachable"
    ALERT_CLOCK_DRIFT_MIN=5                 the inverter's clock this far from the real time -> one message (0 = never)

Test from the host:  docker exec solis-poller python notify.py --test
"""
import json
import logging
import os
import queue
import sys
import threading
import time
import urllib.parse
import urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo

import faults

log = logging.getLogger("solis-notify")


def fmt_duration(seconds: float) -> str:
    m = int(round(seconds / 60))
    if m < 60:
        return f"{m} min"
    h, m = divmod(m, 60)
    return f"{h} h {m} min" if m else f"{h} h"


def fmt_runtime(hours: float | None) -> str:
    if hours is None:
        return "unknown"
    if hours < 1 / 6:
        return "< 10 min"
    return "≈ " + fmt_duration(round(hours * 6) / 6 * 3600)        # nearest 10 minutes


class Telegram:
    def __init__(self, token: str, chat_id: str, post=None, retries: int = 3, backoff_s: float = 5, site: str = ""):
        self.token, self.chat_id = token or "", chat_id or ""
        self.site = site.strip()                 # SITE_NAME: tells two installations apart in one chat
        self.post = post or self._post
        self.retries, self.backoff_s = retries, backoff_s
        self.q: queue.Queue = queue.Queue(maxsize=100)
        self.last_error: str | None = None       # why the last message could not be sent; cleared by the next one that is
        self.last_sent: float | None = None
        if self.enabled:
            threading.Thread(target=self._run, daemon=True, name="telegram").start()

    @property
    def enabled(self) -> bool:
        return bool(self.token and self.chat_id)

    def send(self, text: str) -> None:
        if not self.enabled:
            return
        text = self._titled(text)
        try:
            self.q.put_nowait(text)
        except queue.Full:
            log.warning("telegram queue full, dropping: %s", text)

    def _titled(self, text: str) -> str:
        return f"[{self.site}] {text}" if self.site else text

    def deliver(self, text: str) -> None:
        """Send one message now, in the caller's thread, past the queue; raises when Telegram does not take it."""
        self._attempt(self._titled(text))

    def _attempt(self, text: str) -> None:
        try:
            self.post(text)
        except Exception as exc:
            self.last_error = (str(exc).splitlines() or [type(exc).__name__])[0][:200]
            raise
        self.last_error, self.last_sent = None, time.time()

    def _run(self):
        while True:
            text = self.q.get()
            for attempt in range(self.retries):
                try:
                    self._attempt(text)
                    break
                except Exception as exc:
                    log.warning("telegram send failed (%d/%d): %s", attempt + 1, self.retries, exc)
                    time.sleep(self.backoff_s * (attempt + 1))

    def status(self) -> dict:
        """For the System health card: set up or not, and whether the last message went out."""
        sent = self.last_sent
        return {"enabled": self.enabled, "error": self.last_error,
                "last_sent_age_s": None if sent is None else round(max(0.0, time.time() - sent))}

    def _post(self, text: str) -> None:
        data = urllib.parse.urlencode({"chat_id": self.chat_id, "text": text,
                                       "disable_web_page_preview": "true"}).encode()
        req = urllib.request.Request(f"https://api.telegram.org/bot{self.token}/sendMessage", data=data)
        with urllib.request.urlopen(req, timeout=15) as r:
            body = json.loads(r.read())
        if not body.get("ok"):
            raise RuntimeError(body.get("description", "Telegram error"))


class Alerts:
    """Turns poller events and snapshots into messages. `battery` returns (capacity_kwh, floor_soc)
    or None, for runtime estimates."""

    def __init__(self, send, soc_levels=(50, 30, 20), offline_after_s=300, battery=lambda: None,
                 tz="Europe/Kyiv", clock=time.time, clock_drift_s=300):
        self.send, self.battery, self.clock = send, battery, clock
        self.soc_levels = sorted({int(x) for x in soc_levels}, reverse=True)
        self.offline_after_s = offline_after_s
        self.clock_drift_s = clock_drift_s      # 0 = never mention the inverter's clock
        self.drift_sent = False
        self._drift_streak: tuple[bool, int, str] = (False, 0, "")     # (off?, consecutive reads, last read_at)
        self.zone = ZoneInfo(tz)
        self.outage = None                       # (start_ts, soc_at_start)
        self.alarms: dict[str, float] = {}       # key -> start_ts
        self.soc_sent: set[int] = set()
        self.offline_sent = False
        self.first_failure: float | None = None

    def _hhmm(self, ts):
        return datetime.fromtimestamp(ts, self.zone).strftime("%H:%M")

    def _runtime(self, soc, load):
        b = self.battery()
        if not b or soc is None or not load or load < 20:
            return None
        cap, floor = b
        return cap * max(0.0, soc - floor) / 100 / (load / 1000)

    @staticmethod
    def _kw(w):
        return f"{w / 1000:.2f} kW" if w is not None else "unknown load"

    def restore(self, active: list[dict]) -> None:
        """Events still going on when the poller last stopped (EventTracker.active_events()): remember them so the
        end of an outage reports its real start and duration, without announcing them again."""
        for ev in active:
            if ev["kind"] == "outage":
                self.outage = (ev["since"], ev.get("soc"))
                self.soc_sent = {lvl for lvl in self.soc_levels if ev.get("soc") is not None and ev["soc"] <= lvl}
            elif ev["kind"] == "alarm":
                self.alarms[ev["key"]] = ev["since"]

    def events(self, events: list[dict], vals: dict) -> None:
        now = self.clock()
        for ev in events:
            soc, load = ev.get("soc"), faults.runtime_load(vals) or ev.get("load")
            if ev["kind"] == "outage" and ev["state"] == "start":
                self.outage = (now, soc)
                self.soc_sent = {lvl for lvl in self.soc_levels if soc is not None and soc <= lvl}
                self.send(f"⚡ Power outage at {self._hhmm(now)}. Running on battery: {_pct(soc)}, "
                          f"{fmt_runtime(self._runtime(soc, load))} at {self._kw(load)}.")
            elif ev["kind"] == "outage" and ev["state"] == "end":
                start, soc0 = self.outage or (None, None)
                lasted = f"Outage lasted {fmt_duration(now - start)}; battery {_pct(soc0)} → {_pct(soc)}." \
                    if start else f"Battery {_pct(soc)}."
                self.send(f"✅ Power is back ({self._hhmm(now)}). {lasted}")
                self.outage = None
            elif ev["kind"] == "alarm" and ev["state"] == "start":
                self.alarms[ev["key"]] = now
                self.send(f"⚠️ Inverter alarm: {ev['name']} ({ev['severity']}).")
            elif ev["kind"] == "alarm" and ev["state"] == "end":
                start = self.alarms.pop(ev["key"], None)
                after = f" after {fmt_duration(now - start)}" if start else ""
                self.send(f"Alarm cleared: {ev['name']}{after}.")

    def snapshot(self, vals: dict) -> None:
        """Battery levels during an outage: one message per level, the lowest newly crossed one."""
        if not self.outage:
            return
        soc = vals.get("battery_soc")
        if soc is None:
            return
        crossed = [lvl for lvl in self.soc_levels if soc <= lvl and lvl not in self.soc_sent]
        if crossed:
            self.soc_sent.update(crossed)
            load = faults.runtime_load(vals)
            self.send(f"🔋 Battery at {_pct(soc)} during the outage: "
                      f"{fmt_runtime(self._runtime(soc, load))} left at {self._kw(load)}.")

    def clock_drift(self, drift_s: float | None, read_at: str) -> None:
        """The inverter's clock against the real time (device.clock_drift_s), once per device read: a message
        when it has been off by ALERT_CLOCK_DRIFT_MIN on three reads in a row, and one when it is right again.
        Its *_today energy counters reset on its own midnight, so a wrong clock bends the daily totals."""
        if not self.clock_drift_s or drift_s is None or read_at == self._drift_streak[2]:
            return
        off = abs(drift_s) >= self.clock_drift_s
        was, n, _ = self._drift_streak
        n = n + 1 if off == was else 1
        self._drift_streak = (off, n, read_at)
        if n < 3 or off == self.drift_sent:
            return
        self.drift_sent = off
        if off:
            now = self.clock()
            shown = self._hhmm(now + drift_s)
            self.send(f"🕒 The inverter's clock is {fmt_duration(abs(drift_s))} {'ahead' if drift_s > 0 else 'behind'} "
                      f"(it shows {shown} at {self._hhmm(now)}). Its daily energy totals reset at the wrong time until it is set: "
                      f"Settings → General → Inverter clock → Sync.")
        else:
            self.send("🕒 The inverter's clock is right again.")

    def poll_failed(self, error) -> None:
        now = self.clock()
        if self.first_failure is None:
            self.first_failure = now
        if not self.offline_sent and now - self.first_failure >= self.offline_after_s:
            self.offline_sent = True
            self.send(f"📡 Inverter not reachable for {fmt_duration(now - self.first_failure)} "
                      f"(last error: {str(error)[:120]}). The dashboard shows stale data.")

    def poll_ok(self) -> None:
        if self.offline_sent:
            self.send(f"📡 Inverter reachable again after {fmt_duration(self.clock() - self.first_failure)}.")
        self.first_failure, self.offline_sent = None, False


def _pct(v):
    return "unknown" if v is None else f"{round(v)}%"


def telegram_from_env() -> Telegram:
    return Telegram(os.getenv("TELEGRAM_BOT_TOKEN", ""), os.getenv("TELEGRAM_CHAT_ID", ""), site=os.getenv("SITE_NAME", ""))


def from_env(battery=lambda: None) -> Alerts:
    tg = telegram_from_env()
    levels = [x for x in os.getenv("ALERT_SOC_LEVELS", "50,30,20").split(",") if x.strip()]
    alerts = Alerts(tg.send, soc_levels=levels, offline_after_s=float(os.getenv("ALERT_OFFLINE_MIN", "5")) * 60,
                    battery=battery, tz=os.getenv("TZ") or "Europe/Kyiv",
                    clock_drift_s=float(os.getenv("ALERT_CLOCK_DRIFT_MIN", "5")) * 60)
    alerts.telegram = tg
    log.info("Telegram alerts %s", "enabled" if tg.enabled else "off (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set)")
    return alerts


if __name__ == "__main__" and "--test" in sys.argv:
    tg = telegram_from_env()
    if not tg.enabled:
        sys.exit("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set")
    tg._post((f"[{tg.site}] " if tg.site else "") + "✅ Solis alerts are working. You'll get messages about outages, battery levels and alarms here.")
    print("sent")
