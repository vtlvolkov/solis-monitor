import json
import threading
import urllib.error
import urllib.request
from datetime import datetime
from http.server import ThreadingHTTPServer

import pytest

import api
from control import (
    REG_BACKUP_SOC,
    REG_CLOCK,
    REG_EPS_DOD,
    REG_FORCE_CHARGE_SOC,
    REG_MAX_CHARGE_A,
    REG_MAX_CHARGE_SOC,
    REG_OFFGRID_SOC,
    REG_OVERDISCHARGE_SOC,
    REG_STORAGE_SWITCH,
    REG_TOU_CHARGE,
    REG_TOU_DISCHARGE,
    REG_TOU_SWITCH,
    Config,
    ControlError,
    Controller,
)

# Holding registers read from the live S6-EH1P on 2026-10-18.
DUMP = {
    43000: [26, 10, 18, 20, 54, 17, 1, 190, 1, 4, 100, 20, 1350, 1350, 600, 420, 535, 550, 10, 126, 0, 0, 0, 1, 80,
            50, 450, 50, 0, 0],
    43100: [5500, 10, 4700, 1000, 4500, 10, 30, 30, 3105, 600, 33, 1, 2300, 5000, 1, 0, 500, 1000, 1000, 420, 535,
            550, 600, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 30, 20, 200, 260, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    43700: [0, 0, 0, 0, 0, 165, 0, 1, 100, 500, 490, 0, 0, 23, 59, 50, 500, 490, 0, 0, 0, 0, 50, 500, 490, 0, 0, 0,
            0, 50, 500, 490, 0, 0, 0, 0, 50, 500, 490, 0, 0, 0, 0, 50, 500, 490, 0, 0, 0, 0],
    43750: [50, 500, 490, 0, 0, 0, 0] * 6,
}
HOLD = {start + i: v for start, vals in DUMP.items() for i, v in enumerate(vals)}


class FakeInverter:
    def __init__(self, regs=None, keep=True):
        self.regs = {**HOLD, **(regs or {})}
        self.keep = keep          # False: firmware ignores writes
        self.writes = []

    def read_holding(self, reg, count=1):
        return [self.regs[reg + i] for i in range(count)]

    def write_holding(self, reg, value):
        self.writes.append(("fc06", reg, [value]))
        if self.keep:
            self.regs[reg] = value

    def write_block(self, reg, values):
        self.writes.append(("fc16", reg, list(values)))
        if self.keep:
            for i, v in enumerate(values):
                self.regs[reg + i] = v


class Clock:
    def __init__(self):
        self.t = 1_000_000.0

    def __call__(self):
        return self.t


NOW = datetime(2026, 10, 18, 21, 5, 30)


def make(enabled=True, max_charge="100", max_discharge="100", interval="60", keep=True, regs=None):
    cfg = Config({"CONTROL_ENABLED": "true" if enabled else "false", "CURRENT_SCALE": "0.1",
                  "MAX_CHARGE_CURRENT_A": max_charge, "MAX_DISCHARGE_CURRENT_A": max_discharge,
                  "MIN_WRITE_INTERVAL_S": interval, "INFLUX_TOKEN": "secret", "TZ": "Europe/Kyiv"})
    inv, clock, audits = FakeInverter(regs, keep), Clock(), []
    ctl = Controller(inv, cfg, audit=lambda action, **f: audits.append((action, f)), clock=clock,
                     sleep=lambda s: None, now=lambda: NOW)
    return ctl, inv, clock, audits


def err(fn, *args):
    with pytest.raises(ControlError) as e:
        fn(*args)
    return e.value


# ---------------------------------------------------------------- reading

def test_settings_decoding_live_dump():
    s, = [make()[0].settings()]
    assert s["grid_charging"] is True and s["time_of_use_mode"] is False and s["reserve_mode"] is False
    assert s["storage_flags"]["self_use"] is True
    assert s["max_charge_current_a"] == 100.0
    assert s["clock"] == "2026-10-18T20:54:17"
    assert s["battery"] == {"max_charge_soc": 100, "overdischarge_soc": 20, "force_charge_soc": 10,
                            "backup_soc": 80, "offgrid_overdischarge_soc": 30, "eps_dod": 20,
                            "rated_capacity_ah": 126, "float_voltage": 53.5, "equalize_voltage": 55.0}
    c1 = s["tou"]["charge"][0]
    assert c1 == {"slot": 1, "enabled": True, "soc": 100, "current_a": 50.0, "voltage": 49.0,
                  "start": "00:00", "end": "23:59"}
    assert [x["enabled"] for x in s["tou"]["charge"][1:]] == [False] * 5
    assert not any(x["enabled"] for x in s["tou"]["discharge"])
    assert s["control"]["server_time"] == "2026-10-18T21:05:30"


# ---------------------------------------------------------------- guards

def test_disabled_refuses_every_write():
    ctl, inv, *_ = make(enabled=False)
    for setting, value in [("grid_charging", False), ("max_charge_current_a", 30), ("backup_soc", 50),
                           ("clock_sync", True)]:
        assert err(ctl.apply, setting, value).status == 403
    assert inv.writes == []


def test_rate_limit_and_no_change():
    ctl, inv, clock, _ = make()
    assert ctl.apply("max_charge_current_a", 100)["no_change"] is True       # no write, no rate limit
    ctl.apply("max_charge_current_a", 30)
    clock.t += 30
    e = err(ctl.apply, "reserve_mode", True)
    assert e.status == 429 and "30 s" in str(e)
    clock.t += 31
    ctl.apply("reserve_mode", True)
    assert len(inv.writes) == 2


def test_unknown_and_concurrent():
    ctl, inv, *_ = make()
    assert err(ctl.apply, "off_grid", True).status == 400
    ctl.lock.acquire()
    assert err(ctl.apply, "grid_charging", False).status == 409
    assert inv.writes == []


def test_readback_mismatch_reported():
    ctl, inv, _, audits = make(keep=False)
    r = ctl.apply("backup_soc", 40)
    assert r["verified"] is False and "warning" in r
    assert audits[0][1]["verified"] is False


def test_readback_waits_for_a_slow_inverter():
    ctl, inv, *_ = make()
    readbacks = []
    real = inv.read_holding

    def slow(reg, count=1):                       # the first read-back after the write still shows the old value
        if (reg, count) == (REG_MAX_CHARGE_SOC, 1):
            readbacks.append(reg)
            if len(readbacks) == 1:
                return [100]
        return real(reg, count)
    inv.read_holding = slow
    r = ctl.apply("max_charge_soc", 90)
    assert r["verified"] is True and "warning" not in r and r["read_back_raw"] == [90]
    assert len(readbacks) == 2


# ---------------------------------------------------------------- flags

@pytest.mark.parametrize("setting,bit,value,expected", [
    ("grid_charging", 5, False, 0b000001),
    ("time_of_use_mode", 1, True, 0b100011),
    ("reserve_mode", 4, True, 0b110001),
])
def test_flags_touch_only_their_bit(setting, bit, value, expected):
    ctl, inv, *_ = make()
    r = ctl.apply(setting, value)
    assert inv.writes == [("fc06", REG_STORAGE_SWITCH, [expected])] and r["verified"]


def test_flag_requires_bool():
    ctl, inv, *_ = make()
    assert err(ctl.apply, "reserve_mode", 1).status == 400


# ---------------------------------------------------------------- currents

def test_current_scaled_and_bounded():
    ctl, inv, clock, _ = make(max_charge="80")
    r = ctl.apply("max_charge_current_a", 30)
    assert inv.writes == [("fc06", REG_MAX_CHARGE_A, [300])]
    assert r["applied"] == "Max charge current: 100 A -> 30 A"
    clock.t += 61
    for bad in (80.1, -1, "30", True, None):
        assert err(ctl.apply, "max_charge_current_a", bad).status == 400
    assert err(make(max_discharge="0")[0].apply, "max_discharge_current_a", 10).status == 403


# ---------------------------------------------------------------- SOC limits

def test_overdischarge_soc_bounds():
    ctl, inv, *_ = make()
    assert err(ctl.apply, "overdischarge_soc", 10).status == 400     # must stay above force-charge SOC (10)
    assert err(ctl.apply, "overdischarge_soc", 100).status == 400    # must stay below max charge SOC (100)
    assert err(ctl.apply, "overdischarge_soc", 30.5).status == 400
    r = ctl.apply("overdischarge_soc", 30)
    assert inv.writes == [("fc16", REG_OVERDISCHARGE_SOC, [30])] and r["verified"]
    assert r["applied"] == "Over-discharge SOC: 20% -> 30%"


def test_backup_soc_bounds():
    ctl, inv, *_ = make()
    assert err(ctl.apply, "backup_soc", 19).status == 400            # below over-discharge SOC (20)
    assert err(ctl.apply, "backup_soc", 101).status == 400
    ctl.apply("backup_soc", 40)
    assert inv.writes == [("fc16", REG_BACKUP_SOC, [40])]


def test_max_charge_soc_bounds():
    ctl, inv, clock, _ = make()
    assert err(ctl.apply, "max_charge_soc", 79).status == 400        # below backup SOC (80)
    assert err(ctl.apply, "max_charge_soc", 101).status == 400
    assert err(ctl.apply, "max_charge_soc", 90.5).status == 400
    r = ctl.apply("max_charge_soc", 90)
    assert inv.writes == [("fc16", REG_MAX_CHARGE_SOC, [90])] and r["verified"]
    assert r["applied"] == "Max charge SOC: 100% -> 90%"
    clock.t += 61
    assert err(make(regs={43024: 30})[0].apply, "max_charge_soc", 69).status == 400   # absolute minimum 70
    assert make(regs={43024: 30})[0].apply("max_charge_soc", 70)["verified"]


def test_max_charge_soc_stays_above_backup_floors():
    ctl, *_ = make(regs={43024: 30, 43137: 85})                     # off-grid floor 85%
    assert err(ctl.apply, "max_charge_soc", 84).status == 400
    assert ctl.apply("max_charge_soc", 85)["verified"]


def test_force_charge_soc_bounds():
    ctl, inv, *_ = make()
    assert err(ctl.apply, "force_charge_soc", 4).status == 400       # absolute minimum 5
    assert err(ctl.apply, "force_charge_soc", 20).status == 400      # must stay below over-discharge / backup floor (20)
    r = ctl.apply("force_charge_soc", 15)
    assert inv.writes == [("fc16", REG_FORCE_CHARGE_SOC, [15])] and r["verified"]
    assert r["applied"] == "Force-charge SOC: 10% -> 15%"


def test_force_charge_soc_stays_below_backup_floors():
    ctl, *_ = make(regs={43011: 40, 43138: 12})                     # backup-output floor 12%
    assert err(ctl.apply, "force_charge_soc", 12).status == 400
    assert ctl.apply("force_charge_soc", 11)["verified"]


def test_offgrid_floor_bounds():
    ctl, inv, *_ = make()
    assert err(ctl.apply, "offgrid_overdischarge_soc", 10).status == 400    # must stay above force-charge SOC (10)
    assert err(ctl.apply, "offgrid_overdischarge_soc", 100).status == 400   # must stay below max charge SOC (100)
    assert err(ctl.apply, "offgrid_overdischarge_soc", 20.5).status == 400
    r = ctl.apply("offgrid_overdischarge_soc", 20)
    assert inv.writes == [("fc16", REG_OFFGRID_SOC, [20])] and r["verified"]   # 43138 and off-grid mode untouched
    assert r["applied"] == "Off-grid floor: 30% -> 20%"


def test_backup_output_floor_bounds():
    ctl, inv, *_ = make()
    assert err(ctl.apply, "eps_dod", 10).status == 400               # must stay above force-charge SOC (10)
    assert err(ctl.apply, "eps_dod", 100).status == 400              # must stay below max charge SOC (100)
    assert err(ctl.apply, "eps_dod", 20.5).status == 400
    r = ctl.apply("eps_dod", 15)
    assert inv.writes == [("fc16", REG_EPS_DOD, [15])] and r["verified"]     # the off-grid floor next to it untouched
    assert r["applied"] == "Backup-output floor: 20% -> 15%"


@pytest.mark.parametrize("setting", ["offgrid_overdischarge_soc", "eps_dod"])
def test_floors_without_grid_absolute_minimum(setting):
    ctl, *_ = make(regs={43018: 5})
    assert err(ctl.apply, setting, 9).status == 400
    assert ctl.apply(setting, 10)["verified"]


# ---------------------------------------------------------------- time of use

def tou(**kw):
    return {"kind": "charge", "slot": 2, "enabled": True, "start": "23:00", "end": "07:00",
            "current_a": 30, "soc": 100, **kw}


def test_tou_writes_slot_block_then_switch():
    ctl, inv, *_ = make()
    r = ctl.apply("tou_slot", tou())
    base = REG_TOU_CHARGE + 7
    assert inv.writes == [("fc16", base, [100, 300, 490, 23, 0, 7, 0]),   # voltage kept
                          ("fc16", REG_TOU_SWITCH, [0b11])]
    assert r["verified"] is True
    assert r["applied"] == "Charge slot 2: 00:00-00:00 50 A 50% (off) -> 23:00-07:00 30 A 100% (on)"


def test_tou_discharge_slot_and_floor():
    ctl, inv, *_ = make()
    assert err(ctl.apply, "tou_slot", tou(kind="discharge", soc=15)).status == 400   # below over-discharge 20%
    ctl.apply("tou_slot", tou(kind="discharge", slot=1, soc=30, current_a=20))
    assert inv.writes[0] == ("fc16", REG_TOU_DISCHARGE, [30, 200, 490, 23, 0, 7, 0])
    assert inv.writes[1] == ("fc16", REG_TOU_SWITCH, [1 | 1 << 6])


def test_tou_disable_only_writes_switch():
    ctl, inv, *_ = make()
    r = ctl.apply("tou_slot", {"kind": "charge", "slot": 1, "enabled": False, "start": "00:00", "end": "23:59",
                               "current_a": 50, "soc": 100})
    assert inv.writes == [("fc16", REG_TOU_SWITCH, [0])] and r["verified"]


@pytest.mark.parametrize("bad", [
    {"slot": 7}, {"slot": 0}, {"kind": "both"}, {"start": "24:00"}, {"end": "7:00"}, {"start": "07:00", "end": "07:00"},
    {"current_a": 101}, {"current_a": "30"}, {"soc": 5}, {"soc": 101}, {"enabled": "yes"},
])
def test_tou_validation(bad):
    ctl, inv, *_ = make()
    assert err(ctl.apply, "tou_slot", tou(**bad)).status == 400
    assert inv.writes == []


def test_tou_current_needs_limit():
    ctl, inv, *_ = make(max_charge="0")
    assert err(ctl.apply, "tou_slot", tou()).status == 403


# ---------------------------------------------------------------- clock

def test_clock_sync_writes_server_local_time():
    ctl, inv, *_ = make()
    r = ctl.apply("clock_sync", True)
    assert inv.writes == [("fc16", REG_CLOCK, [26, 10, 18, 21, 5, 30])]
    assert r["verified"] is True
    assert r["applied"] == "Inverter clock: 2026-10-18 20:54:17 -> 2026-10-18 21:05:30 (Europe/Kyiv)"
    assert err(ctl.apply, "clock_sync", False).status in (400, 429)


# ---------------------------------------------------------------- HTTP

@pytest.fixture
def server():
    ctl, inv, *_ = make()
    srv = ThreadingHTTPServer(("127.0.0.1", 0), api.make_handler(ctl))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_port}", inv
    srv.shutdown()


def call(url, method="GET", body=None, token="secret"):
    data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
    req = urllib.request.Request(url, data=data, method=method)
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def test_http_requires_token(server):
    url, inv = server
    assert call(url + "/settings", token=None)[0] == 401
    assert call(url + "/settings", token="wrong")[0] == 401
    assert call(url + "/settings", "POST", {"setting": "grid_charging", "value": False}, token="wrong")[0] == 401
    assert inv.writes == []


def test_health_needs_no_token_and_tells_nothing_else(server):
    url, _ = server
    status, body = call(url + "/health", token=None)             # the container healthcheck; no PollStatus wired = alive
    assert status == 200 and body == {"alive": True}


def test_health_follows_the_poll_loop_not_the_inverter():
    import address
    t = [1000.0]
    ctl, *_ = make()
    ctl.poll_status, ctl.poll_interval = address.PollStatus(clock=lambda: t[0]), 10
    srv = ThreadingHTTPServer(("127.0.0.1", 0), api.make_handler(ctl))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{srv.server_port}/health"
    try:
        assert call(url, token=None)[0] == 503                     # the loop never ran
        ctl.poll_status.beat(); ctl.poll_status.failed(ConnectionError("cannot connect"))
        status, body = call(url, token=None)
        assert status == 200 and body["alive"] is True and body["connected"] is False   # unreachable inverter: still healthy
        t[0] += 61
        assert call(url, token=None)[0] == 503                     # the loop stopped turning
    finally:
        srv.shutdown()


def test_control_token_has_its_own_variable_and_falls_back():
    assert Config({"INFLUX_TOKEN": "admin"}).token == "admin"
    assert Config({"INFLUX_TOKEN": "admin", "CONTROL_TOKEN": "ctl"}).token == "ctl"
    assert Config({"INFLUX_TOKEN": "admin", "CONTROL_TOKEN": ""}).token == "admin"


def test_http_get_and_post(server):
    url, inv = server
    status, body = call(url + "/settings")
    assert status == 200 and body["grid_charging"] is True and len(body["tou"]["charge"]) == 6
    status, body = call(url + "/settings", "POST", {"setting": "max_charge_current_a", "value": 25})
    assert status == 200 and body["verified"] is True and inv.writes == [("fc06", REG_MAX_CHARGE_A, [250])]
    assert call(url + "/settings", "POST", b"not json")[0] == 400
    assert call(url + "/settings", "POST", [1, 2])[0] == 400
    assert call(url + "/other")[0] == 404
    assert call(url + "/probe")[0] == 404


def test_cached_settings():
    ctl, inv, clock, _ = make()
    first = ctl.cached_settings()                       # no cache yet: live read
    assert first["grid_charging"] is True
    inv.regs[REG_STORAGE_SWITCH] = 1                    # changed on the inverter panel
    c = ctl.cached_settings()
    assert c["grid_charging"] is True and c["cached_age_s"] == 0       # served from cache
    clock.t += 601
    assert ctl.cached_settings()["grid_charging"] is False            # stale -> live read


def test_change_invalidates_cache():
    ctl, inv, clock, _ = make()
    ctl.cached_settings()
    ctl.apply("reserve_mode", True)
    assert ctl.cached_settings()["reserve_mode"] is True
    assert ctl.cached_settings()["control"]["next_change_in_s"] == 60


def test_retention_over_the_internal_api(tmp_path):
    import downsample
    ctl, *_ = make()
    audits = []
    ctl.audit = lambda action, **f: audits.append((action, f))
    ctl.retention_store = downsample.RetentionStore(str(tmp_path / "retention.json"), "120")
    srv = ThreadingHTTPServer(("127.0.0.1", 0), api.make_handler(ctl))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{srv.server_port}/retention"
    try:
        status, body = call(url)
        assert status == 200 and body["days"] == 120 and body["source"] == "RAW_RETENTION_DAYS" and body["env_days"] == 120
        assert body["min_days"] == 35 and body["max_days"] == 3650 and body["raw_first"] is None
        status, body = call(url, "POST", {"days": 60})
        assert status == 200 and body["days"] == 60 and body["source"] == "saved" and "120 days → 60 days" in body["applied"]
        assert audits[-1][0] == "raw_retention"
        assert call(url, "POST", {"days": 10})[0] == 400 and call(url, "POST", {"days": "x"})[0] == 400 and call(url, "POST", {"n": 1})[0] == 400
        status, body = call(url, "POST", {"days": None})
        assert body["days"] == 120 and body["source"] == "RAW_RETENTION_DAYS"
        assert call(url, token="wrong")[0] == 401
    finally:
        srv.shutdown()


def test_the_weekly_report_is_delivered_before_the_answer():
    import notify
    ctl, *_ = make()
    srv = ThreadingHTTPServer(("127.0.0.1", 0), api.make_handler(ctl))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url, posted = f"http://127.0.0.1:{srv.server_port}/report", []
    try:
        assert call(url, "POST", {"text": "x"}) == (409, {"detail": "Telegram is not set up."})
        ctl.telegram = notify.Telegram("t", "1", post=posted.append, site="Home")
        text = "📊 Week 14–20 Dec\n" + "☀" * 1500                     # longer than the other routes' bodies
        assert call(url, "POST", {"text": text}) == (200, {"sent": True}) and posted == [f"[Home] {text}"]
        for bad in ({"text": ""}, {"text": 5}, {"text": "x" * 3501}, {"text": "x", "chat_id": "2"}, {}):
            assert call(url, "POST", bad)[0] == 400
        assert call(url, "POST", {"text": "x"}, token="wrong")[0] == 401
        def down(_text):
            raise OSError("timed out")
        ctl.telegram.post = down
        assert call(url, "POST", {"text": "x"}) == (502, {"detail": "Telegram did not take the message: timed out"})
        assert len(posted) == 1 and ctl.telegram.status()["error"] == "timed out"
    finally:
        srv.shutdown()


def test_outage_schedule_over_the_internal_api(tmp_path):
    import outages
    ctl, *_ = make()
    ctl.audit = lambda action, **f: None
    class Y:
        def planned(self, source): return {"3.1": {"today": {"slots": [], "date": "2026-11-13T00:00:00+02:00", "status": "ScheduleApplies"}}}
        def streets(self, source, q): return [{"id": 911, "value": "вул. Хрещатик"}]
        def houses(self, source, street, q): return [{"id": 39986, "value": "22"}]
        def group(self, source, street, house): return "20.1" if house == 39986 else None
    ctl.outages = outages.OutageWatcher(outages.OutageStore(str(tmp_path)), Y(), "Europe/Kyiv")
    ctl.outages.reconfigured = lambda: None
    srv = ThreadingHTTPServer(("127.0.0.1", 0), api.make_handler(ctl))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_port}"
    try:
        assert call(base + "/outages")[1]["configured"] is False
        cfg = call(base + "/outages/config")[1]
        assert cfg["source"] is None and [s["key"] for s in cfg["sources"]] == ["yasno-kyiv", "yasno-dnipro-dnem", "yasno-dnipro-cek", "dtek-kyiv-region", "dtek-dnipro", "dtek-odesa"]
        assert call(base + "/outages/streets?source=yasno-kyiv&q=%D0%A5%D1%80%D0%B5%D1%89")[1] == [{"id": 911, "value": "вул. Хрещатик"}]
        assert call(base + "/outages/houses?source=yasno-kyiv&street=911&q=22")[1] == [{"id": 39986, "value": "22"}]
        assert call(base + "/outages/group?source=yasno-kyiv&street=911&house=39986")[1] == {"group": "20.1"}
        assert call(base + "/outages/group?source=yasno-kyiv&street=911&house=1")[0] == 404
        assert call(base + "/outages/streets?source=other&q=x")[0] == 400
        assert call(base + "/outages/streets?source=dtek-kyiv-region&q=x")[0] == 400      # no address lookup for community data
        assert call(base + "/outages/groups?source=yasno-kyiv")[0] == 400 and call(base + "/outages/houses?source=yasno-kyiv&street=abc&q=1")[0] == 400
        status, body = call(base + "/outages/config", "POST", {"source": "yasno-kyiv", "group": "20.1", "alerts": {"before": True, "short": False, "changes": True}})
        assert status == 200 and body["group"] == "20.1" and body["alerts"]["short"] is False
        assert call(base + "/outages/config", "POST", {"source": "yasno-kyiv", "group": "x", "alerts": {}})[0] == 400
        assert call(base + "/outages/config", "POST", {"source": None, "group": None, "alerts": {}})[1]["source"] is None
        status, body = call(base + "/outages/config", "POST", {"source": None, "group": None, "alerts": {}, "overview": False})
        assert status == 200 and body["overview"] is False and call(base + "/outages")[1]["show"] is False
        assert call(base + "/outages/config", "POST", {"source": None, "group": None, "alerts": {}, "other": 1})[0] == 400
        assert call(base + "/outages", token="wrong")[0] == 401
    finally:
        srv.shutdown()
