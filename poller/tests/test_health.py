import json
import threading
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.server import ThreadingHTTPServer

import pytest

import address
import api
import control
import downsample
import health
import notify
import poller

# What InfluxDB 2.7.12 really answers on /metrics (two shards, the lines around them kept)
METRICS = """# HELP storage_shard_disk_size Gauge of the disk size for the shard
# TYPE storage_shard_disk_size gauge
storage_shard_disk_size{bucket="89be7249676c24c8",engine="tsm1",id="3",path="/var/lib/influxdb2/engine/data/89be7249676c24c8/autogen/3",walPath="/var/lib/influxdb2/engine/wal/89be7249676c24c8/autogen/3"} 1506
storage_shard_disk_size{bucket="d6512dc50f9ae857",engine="tsm1",id="1",path="/var/lib/influxdb2/engine/data/d6512dc50f9ae857/autogen/1",walPath="/var/lib/influxdb2/engine/wal/d6512dc50f9ae857/autogen/1"} 3.3534e+04
storage_tsm_files_disk_bytes{bucket="89be7249676c24c8",engine="tsm1",id="3",path="/x",walPath="/y"} 0
storage_wal_size{bucket="d6512dc50f9ae857",engine="tsm1",id="1",path="/x",walPath="/y"} 33534
"""


# ---------------------------------------------------------------- the poll loop's own counts
def test_polls_are_counted_per_hour_and_per_day():
    t = [1_000_000.0]
    s = health.PollStats(clock=lambda: t[0])
    for _ in range(5):
        s.poll(True)
    s.poll(False)
    t[0] += 2 * 3600                                    # two hours later: out of the hour, still in the day
    s.poll(True)
    out = s.summary()
    assert out["polls"] == {"hour": {"ok": 1, "failed": 0}, "day": {"ok": 6, "failed": 1}}
    assert out["uptime_s"] == 7200 and out["response_ms"] is None
    t[0] += 23 * 3600                                   # the first minute is now more than a day old
    assert s.summary()["polls"]["day"] == {"ok": 1, "failed": 0}


def test_old_minutes_are_dropped_and_a_clock_set_back_does_not_count_the_future():
    t = [1_000_000.0]
    s = health.PollStats(clock=lambda: t[0])
    for _ in range(health.DAY_MIN + 30):
        s.poll(True)
        t[0] += 60
    assert len(s.minutes) <= health.DAY_MIN + 11
    assert s.summary()["polls"]["day"]["ok"] == health.DAY_MIN - 1          # the minute we are in has no poll yet
    t[0] -= 3 * 3600                                    # the clock was set back three hours
    assert s.summary()["polls"]["hour"]["ok"] == 60


def test_response_times_are_summarised_in_milliseconds():
    s = health.PollStats(samples=5)
    for seconds in (9.0, 0.05, 0.07, 0.06, 0.3, 0.08):    # the 9 s one fell out of the last five
        s.request(seconds)
    assert s.summary()["response_ms"] == {"median": 70, "p95": 300, "max": 300, "samples": 5}


def test_database_writes_keep_the_last_failure_after_they_work_again():
    t = [1_000_000.0]
    s = health.PollStats(clock=lambda: t[0])
    s.write()
    assert s.summary()["writes"] == {"failing": False, "failed_hour": 0, "failed_day": 0, "error": None, "error_age_s": None}
    s.write(OSError("connection refused\nTraceback ..."))
    w = s.summary()["writes"]
    assert w["failing"] is True and w["failed_hour"] == 1 and w["error"] == "connection refused"
    t[0] += 90
    s.write()
    assert s.summary()["writes"] == {"failing": False, "failed_hour": 1, "failed_day": 1, "error": "connection refused", "error_age_s": 90}


# ---------------------------------------------------------------- the database's size and the disk
def test_database_size_is_the_sum_of_the_shards():
    assert health.parse_size(METRICS) == 1506 + 33534
    assert health.parse_size("# nothing written yet\ninfluxdb_uptime_seconds 5\n") is None
    assert health.parse_size("storage_shard_disk_size{id=\"1\"} oops\n") is None


def test_database_size_is_none_until_asked_and_when_influxdb_does_not_answer():
    answers = [METRICS]

    def fetch():
        if not answers:
            raise OSError("refused")
        return answers.pop()
    db = health.Database("http://influxdb:8086/", fetch=fetch)
    assert db.url == "http://influxdb:8086/metrics" and db.size_bytes() is None
    db.refresh()
    assert db.size_bytes() == 35040
    db.refresh()                                        # failed: better "unknown" than a size from before
    assert db.size_bytes() is None


def test_disk_space(tmp_path):
    d = health.disk(str(tmp_path))
    assert d["total_bytes"] >= d["free_bytes"] > 0
    assert health.disk(str(tmp_path / "missing")) is None


# ---------------------------------------------------------------- the 1-minute task
class Tasks:
    def __init__(self, found=None, fail=False):
        self.found, self.fail = found or [], fail

    def tasks_api(self):
        return self

    def find_tasks(self, name):
        assert name == "solis-1m"
        if self.fail:
            raise OSError("connection refused")
        return self.found


class Task:
    def __init__(self, status="active", run="success", error=None, done=None):
        self.status, self.last_run_status, self.last_run_error, self.latest_completed = status, run, error, done


def test_task_state_is_what_influxdb_said_at_the_last_refresh():
    t = [datetime(2026, 12, 17, 9, 35, 10, tzinfo=timezone.utc).timestamp()]
    client = Tasks([Task(done=datetime(2026, 12, 17, 9, 34, tzinfo=timezone.utc))])
    d = downsample.Downsampler(client, "home", "solis", "solis_1m", clock=lambda: t[0])
    assert d.task_state() is None                       # not asked yet
    d.refresh_task_state()
    assert d.task_state() == {"found": True, "status": "active", "last_run_status": "success", "last_run_error": None, "last_run_age_s": 70, "error": None}
    t[0] += 600                                         # no refresh since: the age grows, nothing is asked
    client.fail = True
    assert d.task_state()["last_run_age_s"] == 670


def test_task_state_failed_missing_and_unreachable():
    d = downsample.Downsampler(Tasks([Task(status="inactive", run="failed", error="could not find bucket " + "x" * 300)]), "home", "solis", "solis_1m")
    d.refresh_task_state()
    s = d.task_state()
    assert s["status"] == "inactive" and s["last_run_status"] == "failed" and len(s["last_run_error"]) == 200 and s["last_run_age_s"] is None
    d = downsample.Downsampler(Tasks(), "home", "solis", "solis_1m")
    d.refresh_task_state()
    assert d.task_state()["found"] is False and d.task_state()["error"] is None
    d = downsample.Downsampler(Tasks(fail=True), "home", "solis", "solis_1m")
    d.refresh_task_state()
    assert d.task_state()["found"] is False and d.task_state()["error"] == "connection refused"


# ---------------------------------------------------------------- Telegram
def test_telegram_remembers_why_the_last_message_failed(monkeypatch):
    monkeypatch.setattr(notify.time, "sleep", lambda s: None)
    sent, fail = threading.Event(), [True]

    def post(text):
        if fail[0]:
            raise RuntimeError("Unauthorized")
        sent.set()
    tg = notify.Telegram("token", "chat", post=post, retries=1)
    assert tg.status() == {"enabled": True, "error": None, "last_sent_age_s": None}
    tg.send("one")
    for _ in range(200):
        if tg.last_error:
            break
        threading.Event().wait(0.01)
    assert tg.status()["error"] == "Unauthorized"
    fail[0] = False
    tg.send("two")
    assert sent.wait(2)
    for _ in range(200):
        if tg.last_error is None:
            break
        threading.Event().wait(0.01)
    assert tg.status()["error"] is None and tg.status()["last_sent_age_s"] is not None
    assert notify.Telegram("", "").status() == {"enabled": False, "error": None, "last_sent_age_s": None}


# ---------------------------------------------------------------- timing the Modbus requests
class Answer:
    def __init__(self, registers=None):
        self.registers = registers

    def isError(self):
        return self.registers is None


class FakeModbus:
    connected = True

    def __init__(self, answer):
        self.answer = answer

    def read_input_registers(self, reg, count, **kw):
        return self.answer

    def close(self):
        pass


def test_only_answered_requests_are_timed(monkeypatch):
    monkeypatch.setattr(poller, "FRAME_GAP_S", 0)
    times = []
    inv = poller.Inverter("192.168.0.105")
    inv.timing = times.append
    inv.client = FakeModbus(Answer([1, 2]))
    assert inv.read_input(33000, 2) == [1, 2]
    assert len(times) == 1 and 0 <= times[0] < 1
    inv.client = FakeModbus(Answer())                   # a Modbus error: a failed reading, not a response time
    with pytest.raises(OSError):
        inv.read_input(33000, 2)
    assert len(times) == 1


# ---------------------------------------------------------------- the report and its route
class Store:
    def __init__(self, configured, **kw):
        self._configured = configured
        self.__dict__.update(kw)

    def configured(self):
        return self._configured


class Watcher:
    last_error, warning = None, "The data may be old"
    store = Store(True, schedule={"fetched_at": "2026-12-17T11:00:00+02:00"})


class Forecaster:
    last_error = "HTTP Error 502"
    store = Store(True, data={"fetched_at": None})


class Mqtt:
    def status(self):
        return {"state": "connected", "error": None, "last_publish_age_s": 4.0, "sent": 10, "dropped": 0}


def wired(tmp_path):
    ctl = control.Controller(object(), control.Config({"INFLUX_TOKEN": "secret"}))
    ctl.addresses = address.AddressStore(str(tmp_path / "inverter.json"), "192.168.0.105", 502, 1)
    ctl.poll_status, ctl.poll_stats = address.PollStatus(), health.PollStats()
    ctl.database = health.Database("http://x", fetch=lambda: METRICS)
    ctl.database.refresh()
    return ctl


def test_report_puts_every_part_together(tmp_path):
    ctl = wired(tmp_path)
    ctl.poll_status.ok()
    ctl.poll_stats.poll(True)
    ctl.poll_stats.request(0.12)
    ctl.outages, ctl.forecast, ctl.mqtt, ctl.telegram = Watcher(), Forecaster(), Mqtt(), notify.Telegram("", "")
    now = datetime(2026, 12, 17, 9, 10, tzinfo=timezone.utc).timestamp()
    r = health.report(ctl, clock=lambda: now, data_dir=str(tmp_path))
    assert r["inverter"]["configured"] is True and r["inverter"]["connected"] is True and r["inverter"]["interval_s"] == 10.0
    assert r["inverter"]["polls"]["hour"] == {"ok": 1, "failed": 0} and r["inverter"]["response_ms"]["median"] == 120
    assert r["database"]["size_bytes"] == 35040 and r["database"]["disk"]["free_bytes"] > 0 and r["database"]["writes"]["failing"] is False
    assert r["task"] is None                            # no downsampler wired
    assert r["telegram"] == {"enabled": False, "error": None, "last_sent_age_s": None}
    assert r["mqtt"] == {"state": "connected", "error": None, "last_publish_age_s": 4.0}
    assert r["outages"] == {"configured": True, "error": None, "warning": "The data may be old", "fetched_age_s": 600}
    assert r["forecast"] == {"configured": True, "error": "HTTP Error 502", "fetched_age_s": None}


def test_report_before_anything_is_wired(tmp_path):
    ctl = control.Controller(object(), control.Config({"INFLUX_TOKEN": "secret"}))
    r = health.report(ctl, data_dir=str(tmp_path / "missing"))
    assert r["inverter"]["configured"] is False and r["inverter"]["polls"] is None and r["uptime_s"] is None
    assert r["database"] == {"writes": None, "size_bytes": None, "disk": None}
    assert r["task"] is None and r["telegram"] is None and r["mqtt"] is None and r["outages"] is None and r["forecast"] is None


def test_route_needs_the_token(tmp_path):
    srv = ThreadingHTTPServer(("127.0.0.1", 0), api.make_handler(wired(tmp_path)))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{srv.server_port}/system-health"
    try:
        with pytest.raises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(url, timeout=5)
        assert e.value.code == 401
        req = urllib.request.Request(url, headers={"Authorization": "Bearer secret"})
        with urllib.request.urlopen(req, timeout=5) as r:
            body = json.load(r)
        assert r.status == 200 and body["inverter"]["configured"] is True and body["database"]["size_bytes"] == 35040
    finally:
        srv.shutdown()
