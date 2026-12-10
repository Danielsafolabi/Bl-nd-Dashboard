"""Debug-bridge listener (app/bridge.py): parsing, state mapping and recording.
The Bluetooth/serial reader itself needs hardware; these tests cover everything after it."""
import importlib

import pytest
from fastapi.testclient import TestClient

from app import bridge


def test_parses_bluetooth_and_console_lines():
    assert bridge.parse_bridge_state("STATE LYING") == "LYING"
    assert bridge.parse_bridge_state("[display] 0xA4 -> LYING") == "LYING"
    assert bridge.parse_bridge_state("[display] FALL_DETECTED -> ALERT") == "ALERT"
    assert bridge.parse_bridge_state("\x00junk[display] NO_FALL -> IDLE") == "IDLE"
    # Console noise and raw forwarded text are not states (no double counting).
    for line in ["received bytes.", "NO_FALL", "[display] State messages resumed.",
                 "[bridge] Ready: GPIO16 RX -> USB console, 115200 8N1.", "STATE", ""]:
        assert bridge.parse_bridge_state(line) is None


def test_line_assembler_handles_split_chunks_and_binary():
    a = bridge.LineAssembler()
    assert a.feed(b"STATE FAL") == []
    assert a.feed(b"LING\nSTATE LY") == ["STATE FALLING"]
    assert a.feed(b"ING\r\n\xa4\xa8") == ["STATE LYING"]


def test_state_mapping_matches_server_states():
    assert bridge.BRIDGE_TO_SERVER["LYING"] == "LAYING"
    assert bridge.BRIDGE_TO_SERVER["RECOVERY"] == "IDLE"
    assert set(bridge.BRIDGE_TO_SERVER.values()) <= {"IDLE", "FALLING", "LAYING", "ALERT"}


def test_parse_mode():
    assert bridge.parse_mode(None) is None
    assert bridge.parse_mode("off") is None
    assert bridge.parse_mode("ble") == ("ble", None)
    assert bridge.parse_mode("serial:COM5") == ("serial", "COM5")
    assert bridge.parse_mode("serial:/dev/cu.usbserial-0001") == ("serial", "/dev/cu.usbserial-0001")
    with pytest.raises(ValueError):
        bridge.parse_mode("wifi")


@pytest.fixture()
def env(monkeypatch):
    monkeypatch.setenv("BLIND_MONGO_URI", "mongomock://")
    monkeypatch.delenv("BLIND_BRIDGE", raising=False)
    from app import db, main
    importlib.reload(db)
    importlib.reload(main)
    from app.security import hash_password, sha256
    with TestClient(main.app) as client:
        d = db.get_db()
        d.users.insert_one({"username": "nurse", "pw_hash": hash_password("correct-horse"), "created_at": db.now()})
        d.devices.insert_one({"_id": "kria-01", "name": "Room 1", "key_hash": sha256("devkey"),
                              "created_at": db.now(), "last_seen": None, "last_epoch": -1, "last_seq": -1,
                              "current_state": None})
        yield client, db, main


def _lines_through_runner(main, device_id, lines):
    runner = bridge.BridgeRunner("serial", "TEST", device_id, main._bridge_apply)
    for line in lines:
        runner._handle(line)
    return runner


def test_bridge_states_are_recorded_like_device_frames(env):
    client, db, main = env
    lines = ["LINK connected TEST", "[display] 0xA1 -> IDLE", "[display] 0xA1 -> IDLE",
             "[display] 0xA2 -> FALLING", "[display] 0xA4 -> LYING", "STATE LYING",
             "[display] 0xA8 -> ALERT", "[display] 0xB0 -> RECOVERY", "STATE IDLE", "STATE DANCING"]
    runner = _lines_through_runner(main, "kria-01", lines)
    ev = list(db.get_db().events.find({"device_id": "kria-01"}).sort("_id", 1))
    assert [(e["prev_state"], e["state"]) for e in ev] == [
        (None, "IDLE"), ("IDLE", "FALLING"), ("FALLING", "LAYING"), ("LAYING", "ALERT"), ("ALERT", "IDLE")]
    st = runner.status()
    assert st["link"] == "connected" and st["frames"] == 8 and st["last_state"] == "IDLE"
    assert st["last_bridge_state"] == "IDLE"


def test_unregistered_device_is_reported_not_created(env):
    client, db, main = env
    runner = _lines_through_runner(main, "kria-99", ["STATE IDLE"])
    assert db.get_db().devices.find_one({"_id": "kria-99"}) is None
    assert "not registered" in runner.status()["detail"]


def test_bridge_status_endpoint_when_disabled(env):
    client, _, _ = env
    assert client.get("/api/bridge").status_code == 401
    assert client.post("/api/auth/login", json={"username": "nurse", "password": "correct-horse"}).status_code == 200
    assert client.get("/api/bridge").json() == {"enabled": False}
