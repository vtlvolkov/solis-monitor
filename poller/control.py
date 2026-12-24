"""
Inverter settings control, used by the web dashboard's Settings page.

Reached through the poller's internal HTTP API (api.py, CONTROL_PORT, Docker network only), so the
poller stays the only Modbus client. This module holds the rules: which settings exist, what each
may be set to, and the safety model around every write. api.py only carries requests and answers.

Safety model
------------
* CONTROL_ENABLED=false (default) -> settings can be read, never written.
* Only the named settings below exist; no raw register writes.
* Currents are bounded by MAX_CHARGE_CURRENT_A / MAX_DISCHARGE_CURRENT_A (0 = refuse),
  SOC values by the inverter's own related limits (force-charge < every other floor < max charge).
* One change at a time, at most one per MIN_WRITE_INTERVAL_S.
* Read-back verification after 3 s (again at 6 and 9 s if it doesn't match yet), and an audit point in measurement "solis_control".

Register addresses were checked against a live S6-EH1P (2026-10-18). It uses the six-slot
Time-of-Use layout (43707..43791); newer "FB00" firmware ignores some single-register
writes, so everything except the long-proven 43110/43117/43118 is written with FC16.
"""
import logging
import os
import re
import threading
import time
from datetime import datetime
from zoneinfo import ZoneInfo

import downsample
import forecast
import health
import mqtt
import outages
import rawread
import scan

log = logging.getLogger("solis-control")

REG_CLOCK = 43000                # 43000..43005: year-2000, month, day, hour, minute, second
REG_MAX_CHARGE_SOC = 43010
REG_OVERDISCHARGE_SOC = 43011
REG_FORCE_CHARGE_SOC = 43018
REG_RATED_AH = 43019
REG_BACKUP_SOC = 43024
REG_STORAGE_SWITCH = 43110       # bitfield, see STORAGE_BITS
REG_MAX_CHARGE_A = 43117
REG_MAX_DISCHARGE_A = 43118
REG_OFFGRID_SOC = 43137
REG_EPS_DOD = 43138              # called a depth of discharge, but holds the SOC to keep (SolisCloud guide, 2.8.12)
REG_TOU_SWITCH = 43707           # bits 0-5 charge slots 1-6, bits 6-11 discharge slots 1-6
REG_TOU_CHARGE = 43708           # 7 registers per slot: SOC, current 0.1 A, voltage 0.1 V, start h, start m, end h, end m
REG_TOU_DISCHARGE = 43750
TOU_SLOTS = 6

BIT_TIME_OF_USE = 1
BIT_RESERVE = 4
BIT_GRID_CHARGE = 5
STORAGE_BITS = {0: "self_use", 1: "time_of_use", 2: "off_grid", 3: "battery_wakeup",
                4: "reserve_battery", 5: "allow_grid_charge", 6: "feed_in_priority",
                7: "batt_ovc", 8: "forcecharge_peakshaving", 9: "battery_current_correction",
                10: "battery_healing", 11: "peak_shaving"}
FLAG_SETTINGS = {"grid_charging": (BIT_GRID_CHARGE, "Grid charging", ("forbidden", "allowed")),
                 "time_of_use_mode": (BIT_TIME_OF_USE, "Time-of-Use mode", ("off", "on")),
                 "reserve_mode": (BIT_RESERVE, "Reserve battery mode", ("off", "on"))}
SOC_SETTINGS = ("overdischarge_soc", "backup_soc", "max_charge_soc", "force_charge_soc", "offgrid_overdischarge_soc",
                "eps_dod")
MIN_MAX_CHARGE_SOC = 70          # conservative: a lower charge ceiling is almost always a typo
MIN_FORCE_CHARGE_SOC = 5
MIN_OFFGRID_SOC = 10             # the range SolisCloud allows starts here, for both floors without the grid
CURRENT_REGS = {"max_charge_current_a": REG_MAX_CHARGE_A, "max_discharge_current_a": REG_MAX_DISCHARGE_A}
SETTLE_S = 3                     # some firmwares revert a value within seconds
READBACKS = 3                    # others show the new value only later (43010 took > 3 s): read up to 3 times, 3 s apart
HHMM = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")


class ControlError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


class Config:
    def __init__(self, env=os.environ):
        self.enabled = env.get("CONTROL_ENABLED", "false").lower() in ("1", "true", "yes")
        self.scale = float(env.get("CURRENT_SCALE", "0.1"))            # amps per raw unit of 43117/43118
        self.max_a = {"max_charge_current_a": float(env.get("MAX_CHARGE_CURRENT_A", "0")),
                      "max_discharge_current_a": float(env.get("MAX_DISCHARGE_CURRENT_A", "0"))}
        self.min_interval = float(env.get("MIN_WRITE_INTERVAL_S", "60"))
        # The web service's secret for this API. Its own variable, so the web container need not hold the InfluxDB
        # admin token; installs made before it existed have only INFLUX_TOKEN, which both sides then fall back to.
        self.token = env.get("CONTROL_TOKEN") or env.get("INFLUX_TOKEN", "")
        self.port = int(env.get("CONTROL_PORT", "8780"))
        self.tz = env.get("TZ") or "Europe/Kyiv"


def _hhmm(h, m):
    return f"{h:02d}:{m:02d}"


def decode_slots(regs: list[int], switch: int, bit0: int) -> list[dict]:
    out = []
    for i in range(TOU_SLOTS):
        soc, cur, volt, sh, sm, eh, em = regs[i * 7:i * 7 + 7]
        out.append({"slot": i + 1, "enabled": bool(switch >> (bit0 + i) & 1), "soc": soc,
                    "current_a": round(cur / 10, 1), "voltage": round(volt / 10, 1),
                    "start": _hhmm(sh, sm), "end": _hhmm(eh, em)})
    return out


def decode_settings(h: dict[int, int], scale: float) -> dict:
    """h: holding register -> raw value for the blocks read by Controller.settings."""
    sw = h[REG_STORAGE_SWITCH]
    y, mo, d, hh, mi, s = (h[REG_CLOCK + i] for i in range(6))
    try:
        clock = datetime(2000 + y, mo, d, hh, mi, s).isoformat()
    except ValueError:
        clock = None
    tou_sw = h[REG_TOU_SWITCH]
    ch, dis = h[REG_MAX_CHARGE_A], h[REG_MAX_DISCHARGE_A]
    return {
        "storage_switch_raw": sw,
        "storage_flags": {name: bool(sw >> bit & 1) for bit, name in STORAGE_BITS.items()},
        "grid_charging": bool(sw >> BIT_GRID_CHARGE & 1),
        "time_of_use_mode": bool(sw >> BIT_TIME_OF_USE & 1),
        "reserve_mode": bool(sw >> BIT_RESERVE & 1),
        "max_charge_current_raw": ch,
        "max_discharge_current_raw": dis,
        "max_charge_current_a": round(ch * scale, 1),
        "max_discharge_current_a": round(dis * scale, 1),
        "battery": {
            "max_charge_soc": h[REG_MAX_CHARGE_SOC],
            "overdischarge_soc": h[REG_OVERDISCHARGE_SOC],
            "force_charge_soc": h[REG_FORCE_CHARGE_SOC],
            "backup_soc": h[REG_BACKUP_SOC],
            "offgrid_overdischarge_soc": h[REG_OFFGRID_SOC],
            "eps_dod": h[REG_EPS_DOD],
            "rated_capacity_ah": h[REG_RATED_AH],
            "float_voltage": round(h[43016] / 10, 1),
            "equalize_voltage": round(h[43017] / 10, 1),
        },
        "clock": clock,
        "tou": {
            "switch_raw": tou_sw,
            "charge": decode_slots([h[REG_TOU_CHARGE + i] for i in range(42)], tou_sw, 0),
            "discharge": decode_slots([h[REG_TOU_DISCHARGE + i] for i in range(42)], tou_sw, 6),
        },
    }


# (start, count) holding blocks read for the settings page, each <= 50 registers
SETTINGS_BLOCKS = ((43000, 25), (43110, 9), (43137, 2), (43707, 43), (43750, 42))


class Controller:
    def __init__(self, inverter, cfg: Config, audit=None, clock=time.time, sleep=time.sleep, now=None):
        self.inv, self.cfg = inverter, cfg
        self.audit = audit or (lambda action, **fields: None)
        self.clock, self.sleep = clock, sleep
        self.now = now or (lambda: datetime.now(ZoneInfo(cfg.tz)).replace(tzinfo=None))
        self.last_write = 0.0
        self.lock = threading.Lock()                 # one change at a time
        self.devices = None                          # device.DeviceReader, set by poller.main
        self.retention_store = None                  # downsample.RetentionStore, set by poller.main
        self.outages = None                          # outages.OutageWatcher, set by poller.main
        self.mqtt = None                             # mqtt.MqttPublisher, set by poller.main
        self.forecast = None                         # forecast.Forecaster, set by poller.main
        self.downsampler = None                      # downsample.Downsampler, for the oldest readings
        self.addresses = None                        # address.AddressStore, set by poller.main
        self.poll_status = None                      # address.PollStatus, set by poller.main
        self.poll_stats = None                       # health.PollStats, set by poller.main
        self.database = None                         # health.Database (its size on disk), set by poller.main
        self.telegram = None                         # notify.Telegram, set by poller.main
        self.poll_interval = 10.0
        self.scan_lock = threading.Lock()            # one network scan at a time
        self._settings_cache = None                  # last settings() result, for /settings/cached
        self._settings_at = -1e9

    def _wait_s(self) -> int:
        return max(0, int(self.cfg.min_interval - (self.clock() - self.last_write) + 0.999))

    def _read(self) -> dict[int, int]:
        h = {}
        for start, n in SETTINGS_BLOCKS:
            for i, v in enumerate(self.inv.read_holding(start, n)):
                h[start + i] = v
        return h

    def settings(self) -> dict:
        s = decode_settings(self._read(), self.cfg.scale)
        s["control"] = {
            "enabled": self.cfg.enabled,
            "current_scale": self.cfg.scale,
            "limits": dict(self.cfg.max_a),
            "min_interval_s": self.cfg.min_interval,
            "next_change_in_s": self._wait_s(),
            "server_time": self.now().isoformat(timespec="seconds"),
        }
        self._settings_cache, self._settings_at = s, self.clock()
        return s

    def cached_settings(self, max_age_s: float = 600) -> dict:
        """Last settings read (refreshed in the background and after every change); live read if stale.
        server_time and the rate-limit countdown are always current."""
        if self._settings_cache is None or self.clock() - self._settings_at > max_age_s:
            return self.settings()
        s = dict(self._settings_cache)
        s["control"] = {**s["control"], "next_change_in_s": self._wait_s(),
                        "server_time": self.now().isoformat(timespec="seconds")}
        s["cached_age_s"] = round(self.clock() - self._settings_at)
        return s

    def apply(self, setting: str, value) -> dict:
        if not self.lock.acquire(blocking=False):
            raise ControlError(409, "Another change is in progress.")
        try:
            return self._apply(setting, value)
        finally:
            self.lock.release()

    def battery_capacity(self) -> dict:
        if self.devices is None:
            raise ControlError(503, "Device details are not ready yet.")
        return self.devices.capacity_info()

    def set_battery_capacity(self, kwh) -> dict:
        """The capacity used for runtime estimates and outage alerts (the app's own value, nothing is written
        to the inverter, so CONTROL_ENABLED does not apply). None = back to BATTERY_CAPACITY_KWH or the inverter."""
        before = self.battery_capacity()
        try:
            after = self.devices.set_capacity(kwh)
        except ValueError as exc:
            raise ControlError(400, str(exc)[:1].upper() + str(exc)[1:] + ".") from exc
        summary = (f"Battery capacity: {before['capacity_kwh'] if before['capacity_kwh'] is not None else '--'}"
                   f" → {after['capacity_kwh'] if after['capacity_kwh'] is not None else '--'} kWh"
                   + ("" if after["source"] == "saved" else f" (from {after['source']})"))
        self.audit("battery_capacity", before=str(before["capacity_kwh"]), written=str(kwh), verified=True, summary=summary)
        return {**after, "applied": summary}

    # ------------------------------------------------------------------ how long the 10-second readings are kept
    def retention(self) -> dict:
        if self.retention_store is None:
            raise ControlError(503, "The retention setting is not ready yet.")
        days, source = self.retention_store.value()
        env = self.retention_store.env_raw
        return {"days": days, "source": source, "saved_days": self.retention_store.saved,
                "env_days": None if env is None else downsample.parse_retention(env), "default_days": downsample.parse_retention(None),
                "min_days": downsample.MIN_RAW_DAYS, "max_days": downsample.MAX_RAW_DAYS,
                **(self.downsampler.history() if self.downsampler else {"raw_first": None, "agg_first": None})}

    def set_retention(self, days) -> dict:
        """Days of 10-second readings to keep (the app's own value; CONTROL_ENABLED does not apply). None = back to
        RAW_RETENTION_DAYS or 90. Fewer days delete the older readings at the next daily run, not now."""
        before = self.retention()
        try:
            self.retention_store.set(days)
        except ValueError as exc:
            raise ControlError(400, str(exc)[:1].upper() + str(exc)[1:] + ".") from exc
        after = self.retention()
        def name(d):
            return "all" if d == 0 else f"{d} days"
        summary = f"10-second readings kept: {name(before['days'])} → {name(after['days'])}" + ("" if after["source"] == "saved" else f" (from {after['source']})")
        self.audit("raw_retention", before=str(before["days"]), written=str(days), verified=True, summary=summary)
        return {**after, "applied": summary}

    # ------------------------------------------------------------------ the planned outage schedule (the app's own setting)
    def _watcher(self):
        if self.outages is None:
            raise ControlError(503, "The outage schedule is not ready yet.")
        return self.outages

    def outage_schedule(self) -> dict:
        return self._watcher().payload()

    def outage_check(self) -> dict:
        """Schedule vs reality: the kept schedule compared with the recorded outages."""
        return self._watcher().check()

    def outage_period(self, days=None, day=None) -> dict:
        """Schedule vs reality over the last 7/30/90 days or one local day (the Events page)."""
        try:
            return self._watcher().period(int(days) if days is not None else None, day)
        except ValueError as exc:
            raise ControlError(400, str(exc)) from exc

    # ------------------------------------------------------------------ the solar forecast (the app's own setting)
    def _forecaster(self):
        if self.forecast is None:
            raise ControlError(503, "The poller is still starting.")
        return self.forecast

    def solar_forecast(self) -> dict:
        return self._forecaster().payload()

    def solar_forecast_hours(self) -> dict:
        return self._forecaster().hours()

    def forecast_config(self) -> dict:
        f = self._forecaster()
        return {"config": f.store.config, "configured": f.store.configured(), "error": f.last_error,
                "fetched_at": f.store.data["fetched_at"], "max_arrays": forecast.MAX_ARRAYS}

    def set_forecast_config(self, body: dict) -> dict:
        """Where the panels are and how they are mounted (the app's own setting: nothing reaches the inverter, so
        CONTROL_ENABLED does not apply). lat null = off."""
        f = self._forecaster()
        before = f.store.config
        try:
            after, changed = f.store.set_config(body)
        except ValueError as exc:
            raise ControlError(400, str(exc)[:1].upper() + str(exc)[1:] + ".") from exc
        def name(c):
            return f"{sum(a['kwp'] for a in c['arrays']):g} kWp" if c and c["lat"] is not None else "off"
        if name(before) != name(after) or changed:
            self.audit("solar_forecast", before=name(before), written=name(after), verified=True, summary=f"Solar forecast: {name(before)} → {name(after)}")
        if changed and f.store.configured():
            f.reconfigured()
        return self.forecast_config()

    # ------------------------------------------------------------------ MQTT (publishing only)
    def _mqtt(self):
        if self.mqtt is None:
            raise ControlError(503, "The poller is still starting.")
        return self.mqtt

    def mqtt_config(self) -> dict:
        return self._mqtt().view()

    def set_mqtt(self, body: dict) -> dict:
        """Where to publish (the app's own setting: nothing reaches the inverter, so CONTROL_ENABLED does not apply).
        The password is kept by the store and never returned."""
        m = self._mqtt()
        before = m.store.config()
        try:
            after = m.store.set(body)
        except mqtt.MqttError as exc:
            raise ControlError(400, str(exc)) from exc
        def name(c):
            return f"{c['host']}:{c['port']} {c['prefix']}" if c["enabled"] else "off"
        self.audit("mqtt", before=name(before), written=name(after), verified=True, summary=f"MQTT: {name(before)} → {name(after)}")
        m.reconfigure()
        return m.view()

    def test_mqtt(self, body: dict) -> dict:
        return self._mqtt().test(body)

    def send_report(self, text) -> dict:
        """The weekly report the web service wrote (it has the tariff and the costs, only the poller has the bot).
        Sent while the caller waits, so it can try again later when Telegram does not take it."""
        if not isinstance(text, str) or not text.strip() or len(text) > 3500:
            raise ControlError(400, "text must have 1 to 3500 characters")
        if self.telegram is None or not self.telegram.enabled:
            raise ControlError(409, "Telegram is not set up.")
        try:
            self.telegram.deliver(text)
        except Exception as exc:
            raise ControlError(502, f"Telegram did not take the message: {self.telegram.last_error}") from exc
        return {"sent": True}

    def outage_config(self) -> dict:
        w = self._watcher()
        return {"source": w.store.source, "group": w.store.group, "alerts": w.store.alerts, "overview": w.store.show_card, "error": w.last_error,
                "fetched_at": (w.store.schedule or {}).get("fetched_at"),
                "sources": [{"key": k, "label": v["label"], "kind": v["kind"], "region": v["region"], "provider": v["provider"], "find": v.get("find")}
                            for k, v in outages.SOURCES.items()]}

    def set_outage_config(self, source, group, alerts, overview=None) -> dict:
        """Source and group (the address is never kept), and which Telegram messages to send. Nothing is written to the
        inverter, so CONTROL_ENABLED does not apply. source None = off."""
        w = self._watcher()
        before = f"{w.store.source or 'off'} {w.store.group or ''}".strip()
        try:
            w.store.set_config(source, group, alerts, overview)
        except ValueError as exc:
            raise ControlError(400, str(exc)[:1].upper() + str(exc)[1:] + ".") from exc
        after = f"{w.store.source or 'off'} {w.store.group or ''}".strip()
        if after != before:
            self.audit("outage_schedule", before=before, written=after, verified=True, summary=f"Outage schedule: {before} → {after}")
            if w.store.configured():
                w.reconfigured()
        return self.outage_config()

    def _lookup(self, fn, *args):
        try:
            return fn(*args)
        except outages.OutageError as exc:
            raise ControlError(502, str(exc)) from exc

    @staticmethod
    def _source(source, kind=None) -> str:
        if source not in outages.SOURCES or (kind and outages.SOURCES[source]["kind"] != kind):
            raise ControlError(400, "Unknown source.")
        return source

    @staticmethod
    def _query(q) -> str:
        q = (q or "").strip()
        if not 1 <= len(q) <= 60:
            raise ControlError(400, "Type at least one character.")
        return q

    @staticmethod
    def _id(v, name) -> int:
        try:
            n = int(v)
        except (TypeError, ValueError):
            raise ControlError(400, f"{name} must be a number.") from None
        if not 0 < n < 10**9:
            raise ControlError(400, f"{name} must be a number.")
        return n

    def outage_groups(self, source) -> list:
        """The groups a community-data source has (the address lookup is Yasno's only)."""
        source = self._source(source)
        if outages.SOURCES[source]["kind"] != "mirror":
            raise ControlError(400, "This source finds the group by address.")
        return self._lookup(self._watcher().mirror.groups, source)

    def outage_streets(self, source, q) -> list:
        return self._lookup(self._watcher().yasno.streets, self._source(source, "yasno"), self._query(q))

    def outage_houses(self, source, street, q) -> list:
        return self._lookup(self._watcher().yasno.houses, self._source(source, "yasno"), self._id(street, "street"), self._query(q))

    def outage_group(self, source, street, house) -> dict:
        g = self._lookup(self._watcher().yasno.group, self._source(source, "yasno"), self._id(street, "street"), self._id(house, "house"))
        if g is None:
            raise ControlError(404, "Yasno does not know a group for this address.")
        return {"group": g}

    # ------------------------------------------------------------------ where the logger is (the app's own setting)
    def health(self) -> dict:
        """Liveness for the container healthcheck: the poll loop still turns (the inverter may well be unreachable)."""
        if not self.poll_status:
            return {"alive": True}
        return self.poll_status.health(self.poll_interval)

    def system_health(self) -> dict:
        """What the System health card shows (Settings -> System): numbers only, the page decides what is fine."""
        return health.report(self, data_dir=os.environ.get("DATA_DIR", "/data"))

    def inverter_address(self) -> dict:
        if self.addresses is None:
            raise ControlError(503, "The poller is still starting.")
        a = self.addresses.value()
        info = self.poll_status.info(self.poll_interval) if self.poll_status else {}
        return {**a, "configured": bool(a["host"]), "env_host": self.addresses.env["host"],
                "saved": self.addresses.saved is not None, **info}

    def set_inverter_address(self, host, port=502, unit=1) -> dict:
        """Point the poller at another logger, no restart needed. host None = back to INVERTER_HOST. Nothing is
        written to the inverter, so CONTROL_ENABLED does not apply."""
        before = self.inverter_address()
        try:
            after = self.addresses.set(host, port, unit)
        except ValueError as exc:
            raise ControlError(400, str(exc)[:1].upper() + str(exc)[1:] + ".") from exc
        self.inv.reconfigure(after["host"], after["port"], after["unit"])
        if self.poll_status:
            self.poll_status.reset()
        if self.devices:
            self.devices.invalidate()                # the cached device details belong to the old logger
        self._settings_cache = None
        log.warning("inverter address: %s -> %s:%s (unit %s, %s)", before["host"] or "none", after["host"], after["port"], after["unit"], after["source"])
        summary = f"Inverter address: {before['host'] or '--'} → {after['host'] or '--'}" + ("" if after["source"] == "saved" else f" (from {after['source']})")
        self.audit("inverter_address", before=before["host"] or "", written=str(host or ""), verified=True, summary=summary)
        return {**self.inverter_address(), "applied": summary}

    def scan_network(self, network) -> dict:
        """Look for the data logger on a home network (a /24). The poller's own connection is closed meanwhile."""
        try:
            prefix = scan.parse_network(network)
        except ValueError as exc:
            raise ControlError(400, str(exc)[:1].upper() + str(exc)[1:] + ".") from exc
        if not self.scan_lock.acquire(blocking=False):
            raise ControlError(409, "A scan is already running.")
        try:
            a = self.addresses.value() if self.addresses else {"port": 502, "unit": 1}
            with self.inv.paused():
                found = scan.scan_network(prefix, a["port"], a["unit"])
        finally:
            self.scan_lock.release()
        log.warning("scan of %s.0/24 found %s", prefix, found or "nothing")
        return {"network": f"{prefix}.0/24", "found": found}

    # ------------------------------------------------------------------ Debug tab: raw reads only
    def debug_read(self, function, address, count) -> dict:
        """One manual register read for the Debug tab (nothing is written, so CONTROL_ENABLED does not apply).
        Goes through the same paced session as the poll loop, so it cannot make a second connection."""
        try:
            function, address, count = rawread.check(function, address, count)
        except ValueError as exc:
            raise ControlError(400, str(exc) + ".") from exc
        started = time.monotonic()
        registers, code = self.inv.raw_read(function, address, count)
        out = {"function": function, "function_name": rawread.FUNCTIONS[function], "address": address, "count": count,
               "unit": self.inv.unit, "ms": round((time.monotonic() - started) * 1000),
               "request": rawread.request_pdu(function, address, count)}
        log.info("debug read fc%s %s..%s -> %s", function, address, address + count - 1,
                 f"exception {code}" if code is not None else f"{count} registers")
        if code is None:
            return {**out, "ok": True, "registers": registers, "response": rawread.response_pdu(function, registers)}
        return {**out, "ok": False, "exception_code": code,
                "exception": rawread.EXCEPTIONS.get(code, f"Exception {code}"),
                "response": rawread.exception_pdu(function, code)}

    # ------------------------------------------------------------------ validation helpers
    @staticmethod
    def _int(value, name, lo, hi):
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value != int(value):
            raise ControlError(400, f"{name} must be a whole number")
        value = int(value)
        if not lo <= value <= hi:
            raise ControlError(400, f"{name} must be between {lo} and {hi}")
        return value

    def _amps(self, value, limit_key, name):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ControlError(400, f"{name} must be a number of amps")
        limit = self.cfg.max_a[limit_key]
        if limit <= 0:
            env = "MAX_DISCHARGE_CURRENT_A" if "discharge" in limit_key else "MAX_CHARGE_CURRENT_A"
            raise ControlError(403, f"{env} is not configured on the server.")
        amps = round(float(value), 1)
        if not 0 <= amps <= limit:
            raise ControlError(400, f"{amps:g} A is outside the allowed range 0..{limit:g} A")
        return amps

    # ------------------------------------------------------------------ apply
    def _apply(self, setting, value):
        if not self.cfg.enabled:
            raise ControlError(403, "Control is disabled on the server (CONTROL_ENABLED=false).")
        wait = self._wait_s()
        if wait > 0:
            raise ControlError(429, f"Rate limit: next change allowed in {wait} s.")
        plan = self._plan(setting, value)        # validates and reads current values; no writes yet
        if plan is None:
            raise ControlError(400, f"unknown setting {setting!r}")
        reg, before, expected, summary, multi = plan
        if expected == before:
            return {"no_change": True, "summary": summary, "register": reg, "before_raw": before}

        self.last_write = self.clock()               # counts even if the write fails
        if multi:
            self.inv.write_block(reg, expected)
        else:
            self.inv.write_holding(reg, expected[0])
        extra = getattr(self, "_after_write", None)
        if extra:
            extra()
        for _ in range(READBACKS):
            self.sleep(SETTLE_S)
            after = self.inv.read_holding(reg, len(expected))
            ok = self._verify(setting, after, expected)
            if ok:
                break
        self.audit(setting, register=reg, before=_fmt(before), written=_fmt(expected), read_back=_fmt(after),
                   verified=ok, summary=summary)
        result = {"applied": summary, "register": reg, "before_raw": before,
                  "written_raw": expected, "read_back_raw": after, "verified": ok}
        self._settings_at = -1e9                     # cached settings are stale now
        if not ok:
            result["warning"] = ("The inverter did not keep the value. This firmware may only allow "
                                 "this setting from the front panel or SolisCloud. Don't keep retrying.")
        return result

    def _verify(self, setting, after, expected):
        if setting == "clock_sync":                  # seconds tick during the settle delay
            return after[:4] == expected[:4] and abs((after[4] * 60 + after[5]) - (expected[4] * 60 + expected[5])) <= SETTLE_S * READBACKS + 5
        if setting == "tou_slot":
            return after == expected and self._tou_switch_ok()
        return after == expected

    def _plan(self, setting, value):
        """-> (register, before[list], expected[list], summary, use_fc16) or None for unknown."""
        self._after_write = None
        if setting in FLAG_SETTINGS:
            if not isinstance(value, bool):
                raise ControlError(400, f"{setting} must be true or false")
            bit, label, words = FLAG_SETTINGS[setting]
            before = self.inv.read_holding(REG_STORAGE_SWITCH)[0]
            new = before | (1 << bit) if value else before & ~(1 << bit)
            return (REG_STORAGE_SWITCH, [before], [new],
                    f"{label}: {words[before >> bit & 1]} -> {words[int(value)]}", False)

        if setting in CURRENT_REGS:
            amps = self._amps(value, setting, setting)
            reg = CURRENT_REGS[setting]
            raw = int(round(amps / self.cfg.scale))
            if not 0 <= raw <= 0xFFFF:
                raise ControlError(400, "value does not fit the register")
            before = self.inv.read_holding(reg)[0]
            which = "charge" if reg == REG_MAX_CHARGE_A else "discharge"
            return reg, [before], [raw], f"Max {which} current: {round(before * self.cfg.scale, 1):g} A -> {amps:g} A", False

        if setting in SOC_SETTINGS:
            lim = self.inv.read_holding(REG_MAX_CHARGE_SOC, 15)          # 43010..43024
            max_soc, over, force, backup = lim[0], lim[1], lim[8], lim[14]
            offgrid, eps = self.inv.read_holding(REG_OFFGRID_SOC, 2)     # 43137, 43138
            if setting == "overdischarge_soc":
                soc = self._int(value, "Over-discharge SOC", max(MIN_FORCE_CHARGE_SOC, force + 1), max_soc - 1)
                return (REG_OVERDISCHARGE_SOC, [over], [soc], f"Over-discharge SOC: {over}% -> {soc}%", True)
            if setting == "backup_soc":
                soc = self._int(value, "Backup SOC", over, max_soc)
                return REG_BACKUP_SOC, [backup], [soc], f"Backup (reserve) SOC: {backup}% -> {soc}%", True
            if setting == "max_charge_soc":                              # stays above every other floor
                soc = self._int(value, "Max charge SOC", max(MIN_MAX_CHARGE_SOC, over + 1, backup, offgrid, eps), 100)
                return REG_MAX_CHARGE_SOC, [max_soc], [soc], f"Max charge SOC: {max_soc}% -> {soc}%", True
            if setting == "offgrid_overdischarge_soc":                   # only the floor; off-grid mode itself is never switched
                soc = self._int(value, "Off-grid floor", max(MIN_OFFGRID_SOC, force + 1), max_soc - 1)
                return REG_OFFGRID_SOC, [offgrid], [soc], f"Off-grid floor: {offgrid}% -> {soc}%", True
            if setting == "eps_dod":
                soc = self._int(value, "Backup-output floor", max(MIN_OFFGRID_SOC, force + 1), max_soc - 1)
                return REG_EPS_DOD, [eps], [soc], f"Backup-output floor: {eps}% -> {soc}%", True
            soc = self._int(value, "Force-charge SOC", MIN_FORCE_CHARGE_SOC, min(over, offgrid, eps) - 1)
            return REG_FORCE_CHARGE_SOC, [force], [soc], f"Force-charge SOC: {force}% -> {soc}%", True

        if setting == "tou_slot":
            return self._plan_tou(value)

        if setting == "clock_sync":
            if value is not True:
                raise ControlError(400, "clock_sync must be true")
            before = self.inv.read_holding(REG_CLOCK, 6)
            n = self.now()
            new = [n.year - 2000, n.month, n.day, n.hour, n.minute, n.second]
            old = f"20{before[0]:02d}-{before[1]:02d}-{before[2]:02d} {before[3]:02d}:{before[4]:02d}:{before[5]:02d}"
            return REG_CLOCK, before, new, f"Inverter clock: {old} -> {n.strftime('%Y-%m-%d %H:%M:%S')} ({self.cfg.tz})", True

        return None

    def _plan_tou(self, v):
        if not isinstance(v, dict):
            raise ControlError(400, "tou_slot must be an object")
        kind = v.get("kind")
        if kind not in ("charge", "discharge"):
            raise ControlError(400, "kind must be charge or discharge")
        slot = self._int(v.get("slot"), "slot", 1, TOU_SLOTS)
        if not isinstance(v.get("enabled"), bool):
            raise ControlError(400, "enabled must be true or false")
        times = []
        for k in ("start", "end"):
            m = HHMM.match(str(v.get(k, "")))
            if not m:
                raise ControlError(400, f"{k} must be HH:MM (00:00-23:59)")
            times += [int(m.group(1)), int(m.group(2))]
        if times[:2] == times[2:]:
            raise ControlError(400, "start and end must differ")
        limit_key = "max_charge_current_a" if kind == "charge" else "max_discharge_current_a"
        amps = self._amps(v.get("current_a"), limit_key, "current_a")
        floor = self.inv.read_holding(REG_OVERDISCHARGE_SOC)[0]
        soc = self._int(v.get("soc"), "SOC", 10 if kind == "charge" else floor, 100)

        base = (REG_TOU_CHARGE if kind == "charge" else REG_TOU_DISCHARGE) + (slot - 1) * 7
        before = self.inv.read_holding(base, 7)
        new = [soc, int(round(amps * 10)), before[2], *times]       # keep the cut-off voltage as is
        bit = (slot - 1) + (0 if kind == "charge" else 6)
        sw = self.inv.read_holding(REG_TOU_SWITCH)[0]
        sw_new = sw | (1 << bit) if v["enabled"] else sw & ~(1 << bit)

        def write_switch():
            if sw_new != sw:
                self.inv.write_block(REG_TOU_SWITCH, [sw_new])
        self._after_write = write_switch
        self._tou_switch_expected = sw_new
        was = ("on" if sw >> bit & 1 else "off")
        summary = (f"{kind.capitalize()} slot {slot}: "
                   f"{_hhmm(*before[3:5])}-{_hhmm(*before[5:7])} {before[1] / 10:g} A {before[0]}% ({was}) -> "
                   f"{v['start']}-{v['end']} {amps:g} A {soc}% ({'on' if v['enabled'] else 'off'})")
        if new == before and sw_new == sw:
            return base, before, before, summary, True
        if new == before:                            # only the enable bit changes
            self._after_write = None
            return REG_TOU_SWITCH, [sw], [sw_new], summary, True
        return base, before, new, summary, True

    def _tou_switch_ok(self):
        return self.inv.read_holding(REG_TOU_SWITCH)[0] == self._tou_switch_expected


def _fmt(regs):
    return regs[0] if len(regs) == 1 else ",".join(map(str, regs))
