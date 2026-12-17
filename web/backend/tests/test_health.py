import json
from datetime import datetime, timezone

from fastapi.testclient import TestClient

from app.config import Settings
from app.control import PollerUnavailable
from app.main import create_app

NOW = datetime(2026, 12, 17, 12, 0, tzinfo=timezone.utc)
AUTH = ("me", "pw")
REPORT = {"uptime_s": 3600, "inverter": {"configured": True, "connected": True}, "database": {"size_bytes": 35040}, "task": None,
          "telegram": None, "mqtt": None, "outages": None, "forecast": None}


class Control:
    def __init__(self, status=200, body=None, down=False):
        self.status, self.body, self.down = status, body or REPORT, down

    def system_health(self):
        if self.down:
            raise PollerUnavailable("connection refused")
        return self.status, dict(self.body)


class Env:
    def __init__(self, tmp_path, control=None, managed_by="", bridge=True, auth="me:pw", settings_only=False):
        self.control, self.backups = tmp_path / "control", tmp_path / "backups"
        self.control.mkdir(parents=True)
        self.backups.mkdir()
        if bridge:
            (self.control / "bridge.json").write_text(json.dumps({"enabled": True, "version": "v0.13.0"}))
            (self.control / "backup-config.json").write_text(json.dumps({"schedule": "03:00", "scheduler": True}))
        s = Settings(static_dir="/nonexistent", basic_auth=auth, auth_settings_only=settings_only, solis_version="v0.13.0",
                     update_dir=str(self.control), backup_dir=str(self.backups), updates_managed_by=managed_by)
        self.client = TestClient(create_app(repo=object(), control=control or Control(), settings=s, now=lambda: NOW))

    def write(self, name, body):
        (self.control / name).write_text(json.dumps(body))

    def get(self):
        r = self.client.get("/api/settings/system-health", auth=AUTH)
        assert r.status_code == 200
        return r.json()


def index(*created):
    return {"files": [{"name": f"solis-monitor-Home-202612{i + 10}-030000.tar.gz", "size": 5, "created": c} for i, c in enumerate(created)]}


def test_the_pollers_report_is_passed_on_with_the_backups(tmp_path):
    e = Env(tmp_path)
    e.write("backups.json", index("2026-12-15T01:00:05Z", "2026-12-17T01:00:05Z", "2026-12-16T01:00:05Z"))
    body = e.get()
    assert body["poller"] == REPORT and body["poller_error"] is None and body["version"] == "v0.13.0"
    assert body["backup"] == {"managed_by": None, "set_up": True, "count": 3, "last_age_s": 11 * 3600 - 5, "schedule": "03:00",
                              "failed": None, "copy_failed": None}


def test_it_still_answers_when_the_poller_does_not(tmp_path):
    body = Env(tmp_path, control=Control(down=True)).get()
    assert body["poller"] is None and body["poller_error"] == "Poller unreachable" and body["backup"]["set_up"] is True
    body = Env(tmp_path / "old", control=Control(status=404, body={"detail": "not found"})).get()      # a poller from before this card
    assert body["poller"] is None and body["poller_error"] == "not found"
    body = Env(tmp_path / "none", control=object()).get()
    assert body["poller"] is None


def test_no_backups_yet_and_not_set_up(tmp_path):
    b = Env(tmp_path, bridge=False).get()["backup"]
    assert b == {"managed_by": None, "set_up": False, "count": 0, "last_age_s": None, "schedule": None, "failed": None, "copy_failed": None}


def test_a_failed_backup_counts_until_a_newer_one_is_made(tmp_path):
    e = Env(tmp_path)
    e.write("backups.json", index("2026-12-16T01:00:05Z"))
    e.write("backup-status.json", {"state": "failed", "message": "No space left on device", "started": "2026-12-17T01:00:00Z", "finished": "2026-12-17T01:00:09Z"})
    assert e.get()["backup"]["failed"] == "No space left on device"
    e.write("backups.json", index("2026-12-16T01:00:05Z", "2026-12-17T09:00:00Z"))       # made by hand afterwards
    assert e.get()["backup"]["failed"] is None
    e.write("backup-status.json", {"state": "ok", "started": "2026-12-17T10:00:00Z", "finished": "2026-12-17T10:00:09Z"})
    assert e.get()["backup"]["failed"] is None


def test_a_failed_copy_to_the_server_is_reported(tmp_path):
    e = Env(tmp_path)
    e.write("backup-remote.json", {"kind": "webdav", "url": "https://dav.example.com/files", "user": "me", "folder": "solis", "keep": 14,
                                   "last": {"state": "failed", "message": "401 Unauthorized", "at": "2026-12-17T01:01:00Z"}})
    assert e.get()["backup"]["copy_failed"] == "401 Unauthorized"
    e.write("backup-remote.json", {"kind": "webdav", "url": "https://dav.example.com/files", "user": "me", "folder": "solis", "keep": 14,
                                   "last": {"state": "ok", "message": "", "at": "2026-12-17T01:01:00Z"}})
    assert e.get()["backup"]["copy_failed"] is None


def test_a_platform_that_makes_the_backups_itself(tmp_path):
    b = Env(tmp_path, managed_by="umbrelOS").get()["backup"]
    assert b["managed_by"] == "umbrelOS" and b["set_up"] is False and b["last_age_s"] is None


def test_it_sits_behind_the_settings_login(tmp_path):
    e = Env(tmp_path, settings_only=True)
    assert e.client.get("/api/settings/system-health").status_code == 401
    assert e.client.get("/api/settings/system-health", auth=("me", "wrong")).status_code == 401
    assert Env(tmp_path / "open", auth="").client.get("/api/settings/system-health").status_code == 200     # no password configured: like every other read
