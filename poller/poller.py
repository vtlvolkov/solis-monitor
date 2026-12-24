#!/usr/bin/env python3
"""
Solis hybrid inverter -> InfluxDB 2 poller (Modbus TCP).

Reads input registers (FC04) every POLL_INTERVAL seconds and writes one point
to measurement "solis". Also serves the internal control API (api.py + control.py) on the
same Modbus connection, so this process stays the inverter's only client.
Configuration comes from environment variables (see docker-compose.yml / .env).
"""
import inspect
import logging
import os
import signal
import sys
import threading
import time
from contextlib import contextmanager

from influxdb_client import InfluxDBClient, Point
from influxdb_client.client.write_api import SYNCHRONOUS
from pymodbus.client import ModbusTcpClient

import address
import api
import control
import device
import downsample
import faults
import forecast
import health
import mqtt
import notify
import outages
import schedule_check

INVERTER_HOST = os.getenv("INVERTER_HOST", "")
INVERTER_PORT = int(os.getenv("INVERTER_PORT", "502"))
MODBUS_UNIT = int(os.getenv("MODBUS_UNIT", "1"))
POLL_INTERVAL = float(os.getenv("POLL_INTERVAL", "10"))

INFLUX_URL = os.getenv("INFLUX_URL", "http://influxdb:8086")
INFLUX_TOKEN = os.environ.get("INFLUX_TOKEN", "")
INFLUX_ORG = os.getenv("INFLUX_ORG", "home")
INFLUX_BUCKET = os.getenv("INFLUX_BUCKET", "solis")
INFLUX_BUCKET_1M = os.getenv("INFLUX_BUCKET_1M") or f"{INFLUX_BUCKET}_1m"     # 1-minute aggregates, see downsample.py

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("solis-poller")

# field: (register, type, scale)
# Verified against a live Solis hybrid on 2026-10-18 (energy balance checks out); addresses and
# scales per the Solis ESINV-33000ID protocol.
REGISTERS = {
    "pv1_voltage":            (33049, "u16", 0.1),
    "pv1_current":            (33050, "u16", 0.1),
    "pv2_voltage":            (33051, "u16", 0.1),
    "pv2_current":            (33052, "u16", 0.1),
    "pv_power":               (33057, "u32", 1),
    "pv_energy_today":        (33035, "u16", 0.1),
    "pv_energy_yesterday":    (33036, "u16", 0.1),
    "pv_energy_month":        (33031, "u32", 1),
    "pv_energy_year":         (33037, "u32", 1),
    "pv_energy_total":        (33029, "u32", 1),
    "battery_temperature":    (33044, "s16", 0.01),  # found with the Debug tab (26.79 -> 26.94 C within hours); inside the PV energy block, no extra read
    "dc_bus_voltage":         (33071, "u16", 0.1),
    "grid_voltage":           (33073, "u16", 0.1),
    "grid_frequency":         (33094, "u16", 0.01),
    "inverter_ac_power":      (33079, "s32", 1),
    "inverter_temperature":   (33093, "s16", 0.1),
    "status_code":            (33095, "u16", 1),     # see faults.STATUS
    "fault_code_01":          (33116, "u16", 1),     # bitfields, see faults.FAULT_BITS
    "fault_code_02":          (33117, "u16", 1),
    "fault_code_03":          (33118, "u16", 1),
    "fault_code_04":          (33119, "u16", 1),
    "fault_code_05":          (33120, "u16", 1),
    "operating_status":       (33121, "u16", 1),
    "meter_power":            (33130, "s32", 1),
    "battery_voltage":        (33133, "u16", 0.1),
    "battery_current":        (33134, "s16", 0.1),
    "battery_direction":      (33135, "u16", 1),   # 0 = charging, 1 = discharging
    "backup_voltage":         (33137, "u16", 0.1),
    "backup_current":         (33138, "u16", 0.1),
    "battery_soc":            (33139, "u16", 1),
    "battery_soh":            (33140, "u16", 1),
    "bms_fault_01":           (33145, "u16", 1),
    "bms_fault_02":           (33146, "u16", 1),
    "house_load_power":       (33147, "u16", 1),
    "backup_load_power":      (33148, "u16", 1),
    "battery_power":          (33149, "s32", 1),
    "battery_charge_total":   (33161, "u32", 1),
    "battery_charge_today":   (33163, "u16", 0.1),
    "battery_charge_yesterday": (33164, "u16", 0.1),
    "battery_discharge_total": (33165, "u32", 1),
    "battery_discharge_today": (33167, "u16", 0.1),
    "battery_discharge_yesterday": (33168, "u16", 0.1),
    "grid_import_total":      (33169, "u32", 1),
    "grid_import_today":      (33171, "u16", 0.1),
    "grid_import_yesterday":  (33172, "u16", 0.1),
    "grid_export_total":      (33173, "u32", 1),
    "grid_export_today":      (33175, "u16", 0.1),
    "grid_export_yesterday":  (33176, "u16", 0.1),
    "load_total":             (33177, "u32", 1),
    "load_consumption_today": (33179, "u16", 0.1),
    "load_yesterday":         (33180, "u16", 0.1),
}

# Solis protocol: at most 50 registers per request, more than 300 ms between frames.
MAX_BLOCK = 50
FRAME_GAP_S = 0.35

# pymodbus renamed the unit-id kwarg over versions: slave -> device_id
_params = inspect.signature(ModbusTcpClient.read_input_registers).parameters
UNIT_KW = "device_id" if "device_id" in _params else "slave"


def _width(typ):
    return 2 if typ in ("u32", "s32") else 1


def build_blocks():
    """Group registers into contiguous read blocks (max 50 regs per the Solis protocol, gaps <= 15)."""
    spans = sorted((r[0], r[0] + _width(r[1])) for r in REGISTERS.values())
    blocks, cur = [], None
    for s, e in spans:
        if cur and s - cur[1] <= 15 and e - cur[0] <= MAX_BLOCK:
            cur[1] = max(cur[1], e)
        else:
            cur = [s, e]
            blocks.append(cur)
    return blocks


BLOCKS = build_blocks()


def decode(hi, lo, typ):
    if typ == "u16":
        return hi
    if typ == "s16":
        return hi - 0x10000 if hi & 0x8000 else hi
    val = (hi << 16) | lo
    if typ == "s32" and val & 0x80000000:
        val -= 0x100000000
    return val


def read_snapshot(read):
    """read(start, count) -> list of input registers (one paced Modbus request)."""
    raw = {}
    for s, e in BLOCKS:
        for i, v in enumerate(read(s, e - s)):
            raw[s + i] = v

    vals = {}
    for name, (reg, typ, scale) in REGISTERS.items():
        v = decode(raw[reg], raw.get(reg + 1, 0), typ) * scale
        vals[name] = round(float(v), 3)

    # 33044 is not in the Solis map: leave it out when it isn't plausibly a battery temperature
    if not -40 <= vals["battery_temperature"] <= 90:
        del vals["battery_temperature"]

    # Derived, sign-normalised fields for the dashboard
    sign = 1 if int(vals["battery_direction"]) == 0 else -1
    vals["battery_power_signed"] = sign * abs(vals["battery_power"])   # + charging, - discharging
    vals["grid_power"] = -vals["meter_power"]                          # + import, - export
    vals["total_load_power"] = vals["house_load_power"] + vals["backup_load_power"]
    return vals


class Inverter:
    """The single Modbus connection, shared by the poll loop and the control API."""

    def __init__(self, host=INVERTER_HOST, port=INVERTER_PORT, unit=MODBUS_UNIT):
        self.host, self.port, self.unit = host, port, unit
        self.client = ModbusTcpClient(host or "invalid", port=port, timeout=3)
        self.lock = threading.Lock()
        self._last = 0.0
        self.timing = None                   # called with the seconds each answered request took (health.PollStats.request)

    def reconfigure(self, host, port, unit) -> bool:
        """Point the connection at another logger (an address saved from the Settings page); True if it changed."""
        with self.lock:
            if (host, port, unit) == (self.host, self.port, self.unit):
                return False
            self.client.close()
            self.host, self.port, self.unit = host, port, unit
            self.client = ModbusTcpClient(host or "invalid", port=port, timeout=3)
            self._last = 0.0
            return True

    @contextmanager
    def paused(self):
        """No Modbus traffic and no open connection while a scan looks for the logger (it takes one client at a time)."""
        with self.lock:
            self.client.close()
            yield

    @contextmanager
    def session(self):
        """One request at a time, spaced at least FRAME_GAP_S apart."""
        with self.lock:
            wait = FRAME_GAP_S - (time.monotonic() - self._last)
            if wait > 0:
                time.sleep(wait)
            if not self.host:
                raise ConnectionError("no inverter address is set")
            if not self.client.connected and not self.client.connect():
                raise ConnectionError(f"cannot connect to {self.host}:{self.port}")
            began = time.monotonic()
            try:
                yield self.client
            except Exception:
                self.client.close()          # force a clean reconnect next time
                raise
            else:
                if self.timing:
                    self.timing(time.monotonic() - began)
            finally:
                self._last = time.monotonic()

    def snapshot(self):
        return read_snapshot(self.read_input)

    def read_holding(self, reg, count=1):
        with self.session() as c:
            rr = c.read_holding_registers(reg, count=count, **{UNIT_KW: self.unit})
            if rr.isError():
                raise OSError(f"read holding {reg} failed: {rr}")
            return rr.registers

    def read_input(self, reg, count=1):
        with self.session() as c:
            rr = c.read_input_registers(reg, count=count, **{UNIT_KW: self.unit})
            if rr.isError():
                raise OSError(f"read input {reg} failed: {rr}")
            return rr.registers

    def raw_read(self, function, address, count):
        """(registers, None), or (None, exception code) when the inverter answers with a Modbus exception. That is an
        answer worth showing, not a broken connection; a timeout or a dropped link raises like any other read."""
        with self.session() as c:
            call = c.read_holding_registers if function == 3 else c.read_input_registers
            rr = call(address, count=count, **{UNIT_KW: self.unit})
            if not rr.isError():
                return list(rr.registers), None
            code = getattr(rr, "exception_code", None)
            if not isinstance(code, int):
                raise OSError(f"read {address}..{address + count - 1} failed: {rr}")
            return None, code

    def write_holding(self, reg, value):
        with self.session() as c:
            rr = c.write_register(reg, value, **{UNIT_KW: self.unit})
            if rr.isError():                 # some firmwares only accept FC16
                rr = c.write_registers(reg, [value], **{UNIT_KW: self.unit})
            if rr.isError():
                raise OSError(f"write {reg}={value} failed: {rr}")

    def write_block(self, reg, values):
        """FC16 (write multiple registers). Newer Solis firmware ignores some FC06 writes."""
        with self.session() as c:
            rr = c.write_registers(reg, list(values), **{UNIT_KW: self.unit})
            if rr.isError():
                raise OSError(f"write {reg}..{reg + len(values) - 1} failed: {rr}")

    def close(self):
        with self.lock:
            self.client.close()


def main():
    if not INFLUX_TOKEN:
        sys.exit("INFLUX_TOKEN is not set")

    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())

    influx = InfluxDBClient(url=INFLUX_URL, token=INFLUX_TOKEN, org=INFLUX_ORG, timeout=120_000)
    writer = influx.write_api(write_options=SYNCHRONOUS)
    # The 1-minute bucket and the InfluxDB task that fills it (plus the history from before it existed), in the background
    # Also the retention split: 10-second readings older than RAW_RETENTION_DAYS are deleted (the aggregates stay)
    # (the number of days can be changed on the Settings page; the saved value wins over RAW_RETENTION_DAYS)
    retention = downsample.RetentionStore(os.getenv("RETENTION_FILE", "/data/retention.json"), os.getenv("RAW_RETENTION_DAYS"))
    downsampler = downsample.Downsampler(influx, INFLUX_ORG, INFLUX_BUCKET, INFLUX_BUCKET_1M, raw_days=retention.days)
    downsampler.run_in_background(stop)
    # The logger's address: saved from the Settings page, else INVERTER_HOST. It can be set (or changed) while we run.
    addresses = address.AddressStore(os.getenv("INVERTER_FILE", "/data/inverter.json"), INVERTER_HOST, INVERTER_PORT, MODBUS_UNIT)
    here = addresses.value()
    inv = Inverter(here["host"], here["port"], here["unit"])
    status = address.PollStatus()
    stats = health.PollStats()                    # for Settings -> System -> System health
    inv.timing = stats.request

    def audit(action, **fields):
        log.warning("CONTROL %s %s", action, fields)
        try:
            p = Point("solis_control").tag("action", action)
            for k, v in fields.items():
                p = p.field(k, v if isinstance(v, (int, float, bool)) else str(v))
            writer.write(bucket=INFLUX_BUCKET, record=p)
        except Exception as exc:
            log.warning("audit write failed: %s", exc)

    ctl = control.Controller(inv, control.Config(), audit=audit)
    ctl.addresses, ctl.poll_status, ctl.poll_interval = addresses, status, POLL_INTERVAL
    ctl.retention_store, ctl.downsampler = retention, downsampler
    ctl.poll_stats, ctl.database = stats, health.Database(INFLUX_URL)
    health.run_in_background(stop, ctl.database, downsampler)
    ctl.devices = device.DeviceReader(inv, ttl=90, capacity=device.CapacityStore(
        os.getenv("CAPACITY_FILE", "/data/battery-capacity.json"), os.getenv("BATTERY_CAPACITY_KWH")))
    server = api.serve(ctl)

    def keep_caches_warm():                       # device/settings reads take seconds; serve them from cache
        n = 0
        while not stop.is_set():
            try:
                ctl.devices.refresh()
                if n % 5 == 0:                        # settings every 5 minutes
                    ctl.settings()
            except Exception as exc:
                log.debug("cache refresh failed: %s", exc)
            n += 1
            stop.wait(60)
    threading.Thread(target=keep_caches_warm, daemon=True, name="cache-warm").start()

    log.info("Polling %s:%s unit %s every %ss -> %s/%s",
             inv.host or "(no address yet)", inv.port, inv.unit, POLL_INTERVAL, INFLUX_URL, INFLUX_BUCKET)
    failures = 0
    told_unset = False
    tracker = faults.EventTracker(path=os.getenv("EVENTS_FILE", "/data/events.json"))

    def battery_for_runtime():                    # (capacity kWh, SOC floor on backup) from cached device info
        d = ctl.devices.cached()
        if d and d["battery"]["capacity_kwh"] and d["backup"]["floor_pct"] is not None:
            return d["battery"]["capacity_kwh"], d["backup"]["floor_pct"]
        return None
    alerts = notify.from_env(battery_for_runtime)
    ctl.telegram = alerts.telegram

    # The planned outage schedule (Yasno): fetched every 15 min while a source is set; Telegram warnings from it
    latest: dict = {}
    profile_cache = {"at": -1e9, "p": {}}

    def load_profile():                           # the usual load by local hour, from the last two weeks (once an hour)
        if time.monotonic() - profile_cache["at"] > 3600:
            try:
                rows = [(r.get_time(), r.get_value()) for t in influx.query_api().query(outages.load_profile_flux(INFLUX_BUCKET)) for r in t.records]
                profile_cache["p"] = outages.load_profile(rows, os.getenv("TZ") or "Europe/Kyiv")
            except Exception as exc:
                log.debug("load profile failed: %s", exc)
            profile_cache["at"] = time.monotonic()
        return profile_cache["p"]

    outage_cache = {"at": -1e9, "v": []}

    def outage_events():                          # recorded grid outages over the kept schedule history (every 10 min)
        if time.monotonic() - outage_cache["at"] > 600:
            try:
                rows = [{"time": r.get_time(), "state": r.get_value()} for t in influx.query_api().query(schedule_check.events_flux(INFLUX_BUCKET))
                        for r in t.records]
                outage_cache["v"] = schedule_check.outage_events(rows)
            except Exception as exc:
                log.debug("outage events for the schedule check failed: %s", exc)
            outage_cache["at"] = time.monotonic()
        return outage_cache["v"]

    def battery_for_outage():                     # (capacity kWh, backup floor SOC, max charge SOC)
        d = ctl.devices.cached()
        if not (d and d["battery"]["capacity_kwh"] and d["backup"]["floor_pct"] is not None):
            return None
        max_soc = (ctl._settings_cache or {}).get("battery", {}).get("max_charge_soc")
        return d["battery"]["capacity_kwh"], d["backup"]["floor_pct"], max_soc

    # The solar forecast (Open-Meteo): fetched every hour while set up; corrected by what the panels really made
    actual_cache = {"at": -1e9, "v": {}}

    def pv_actual():                              # hour -> (PV W mean, battery SOC max), the last two weeks (once an hour)
        if time.monotonic() - actual_cache["at"] > 3600:
            try:
                pv_q, soc_q = forecast.actual_flux(INFLUX_BUCKET)
                rows = [[(r.get_time(), r.get_value()) for t in influx.query_api().query(q) for r in t.records] for q in (pv_q, soc_q)]
                actual_cache["v"] = forecast.actual_rows(*rows)
            except Exception as exc:
                log.debug("PV history for the forecast failed: %s", exc)
            actual_cache["at"] = time.monotonic()
        return actual_cache["v"]

    forecaster = forecast.Forecaster(forecast.ForecastStore(os.getenv("FORECAST_DIR", "/data")), forecast.OpenMeteo(), os.getenv("TZ") or "Europe/Kyiv",
                                     send=alerts.send, actual=pv_actual, load=load_profile)
    ctl.forecast = forecaster
    forecaster.run_in_background(stop)

    watcher = outages.OutageWatcher(outages.OutageStore(os.getenv("OUTAGES_DIR", "/data")), outages.Yasno(), os.getenv("TZ") or "Europe/Kyiv",
                                    send=alerts.send, battery=battery_for_outage, profile=load_profile, events=outage_events,
                                    state=lambda: (latest.get("battery_soc"), latest.get("battery_power_signed"), latest.get("total_load_power")),
                                    pv=lambda: forecaster.watts_at if forecaster.store.configured() and forecaster.store.data["model"] else None)
    ctl.outages = watcher
    watcher.run_in_background(stop)

    # MQTT (Home Assistant, Node-RED, relays): publishing only, off until a broker is set on the Settings page or in .env
    publisher = mqtt.MqttPublisher(mqtt.MqttStore(os.getenv("MQTT_FILE", "/data/mqtt.json"), site=os.getenv("SITE_NAME", "")),
                                   site=os.getenv("SITE_NAME", ""), device=ctl.devices.cached)
    ctl.mqtt = publisher
    publisher.run_in_background(stop)
    next_cache = {"at": -1e9, "v": None}

    def next_outage():                            # the next planned outage's start, from the watcher (once a minute)
        if time.monotonic() - next_cache["at"] > 60:
            try:
                n = watcher.payload().get("next") if watcher.store.configured() else None
                next_cache["v"] = n["start"] if n else None
            except Exception as exc:
                log.debug("next outage for MQTT failed: %s", exc)
            next_cache["at"] = time.monotonic()
        return next_cache["v"]
    if tracker.active_events():                     # still going on when we last stopped: no new start, no new alert
        alerts.restore(tracker.active_events())
        log.info("Resuming with active events: %s", ", ".join(e["name"] for e in tracker.active_events()))

    while not stop.is_set():
        started = time.monotonic()
        status.beat()                                     # for the container healthcheck (GET /health on the control port)
        if not inv.host:                                  # nothing to poll yet: not an outage, so no alert
            if not told_unset:
                log.error("No inverter address yet: enter it on the dashboard's Settings page (General), "
                          "or set INVERTER_HOST. Waiting.")
                told_unset = True
            stop.wait(5)
            continue
        told_unset = False
        try:
            vals = inv.snapshot()
        except Exception as exc:  # keep polling through network blips / reboots
            status.failed(exc)
            stats.poll(False)
            failures += 1
            if failures == 1 or failures % 30 == 0:
                log.warning("Poll failed (%d in a row): %s", failures, exc)
            alerts.poll_failed(exc)
            stop.wait(max(0.0, POLL_INTERVAL - (time.monotonic() - started)))
            continue
        if failures:
            log.info("Recovered after %d failed polls", failures)
        failures = 0
        status.ok()
        stats.poll(True)
        alerts.poll_ok()

        point = Point("solis").tag("host", inv.host)
        for k, v in vals.items():
            point = point.field(k, v)
        records = [point]
        events = tracker.update(vals)                 # grid outages and alarms, on change only
        for ev in events:
            log.warning("EVENT %s %s %s (%s)", ev["kind"], ev["state"], ev["name"], ev["key"])
            p = Point("solis_event").tag("kind", ev["kind"]).tag("key", ev["key"])
            for k in ("state", "name", "severity", "soc", "load"):
                if ev[k] is not None:
                    p = p.field(k, ev[k])
            records.append(p)
        alerts.events(events, vals)                   # Telegram, independent of InfluxDB
        try:                                          # MQTT, independent of both; never in the way of the next poll
            for ev in events:
                publisher.publish_event(ev)
            if publisher.cfg["enabled"]:
                publisher.publish_state(vals, tracker.active_events(), alerts._runtime(vals.get("battery_soc"), faults.runtime_load(vals)),
                                        next_outage(), force=bool(events))
        except Exception as exc:
            log.debug("MQTT publish failed: %s", exc)
        alerts.snapshot(vals)
        latest.clear()                                # for the outage watcher's battery verdict
        latest.update(vals)
        d = ctl.devices.cached()                      # the inverter's clock, from the device read (every 60 s)
        if d:
            alerts.clock_drift(device.clock_drift_s(d["inverter"]["clock"], d["read_at"], ctl.cfg.tz), d["read_at"])
        try:
            writer.write(bucket=INFLUX_BUCKET, record=records)
            stats.write()
        except Exception as exc:
            log.warning("InfluxDB write failed: %s", exc)
            stats.write(exc)
        stop.wait(max(0.0, POLL_INTERVAL - (time.monotonic() - started)))

    server.shutdown()
    inv.close()
    influx.close()
    log.info("Stopped")


if __name__ == "__main__":
    main()
