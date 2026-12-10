"""Demo server with NO MongoDB install: in-memory database, pre-made login and devices.
Data disappears when it stops. For the real thing, use docker compose + uvicorn (see README).

  python tools/demo_server.py          only this computer can connect (simulator, browser)
  python tools/demo_server.py --lan    other devices on your Wi-Fi can connect (real ESP32)
  python tools/demo_server.py --real   use the real MongoDB on localhost:27017 (viewable in Compass)

  login: nurse / testpass123      device keys: key-kria-01, key-kria-02
"""
import os
import socket
import sys

REAL = "--real" in sys.argv
if not REAL:
    os.environ["BLIND_MONGO_URI"] = "mongomock://"
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "server"))

from app import db, main  # noqa: E402
from app.security import hash_password, sha256  # noqa: E402

PORT = 8000
LAN = "--lan" in sys.argv


def lan_ip() -> str:
    """This computer's address on the local network (no traffic is actually sent)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))
        return s.getsockname()[0]
    except OSError:
        return "unknown"
    finally:
        s.close()


db.init_db(30)
d = db.get_db()
# upsert: with real MongoDB the data survives restarts, so don't insert twice
d.users.update_one({"username": "nurse"},
                   {"$setOnInsert": {"pw_hash": hash_password("testpass123"), "created_at": db.now()}}, upsert=True)
for dev_id, name in [("kria-01", "Room 204 bathroom"), ("kria-02", "Room 112 bedroom")]:
    d.devices.update_one({"_id": dev_id}, {"$setOnInsert": {
        "name": name, "key_hash": sha256("key-" + dev_id), "created_at": db.now(),
        "last_seen": None, "last_epoch": -1, "last_seq": -1, "current_state": None}}, upsert=True)

print("Database:", "REAL MongoDB (open Compass -> mongodb://localhost:27017 -> blind)" if REAL else "in-memory (mongomock)")
print(f"Bl!nd demo server: http://localhost:{PORT}  (login nurse / testpass123)")
if LAN:
    print(f"Reachable on your network at http://{lan_ip()}:{PORT}  <- put this in the ESP32's SERVER_URL")
print("Press Ctrl+C to stop.")

import uvicorn  # noqa: E402

uvicorn.run(main.app, host="0.0.0.0" if LAN else "127.0.0.1", port=PORT, log_level="warning")
