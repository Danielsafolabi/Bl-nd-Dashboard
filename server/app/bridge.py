"""Debug-bridge ESP32 -> Bl!nd server, built into the server.

When the server starts with BLIND_BRIDGE set, it listens for the debug-bridge ESP32 and
records each state it sends for one dashboard device, exactly like a frame posted to
POST /api/device/{id}/state:

    Kria FSM -> primary ESP32 -> debug bridge ESP32 --Bluetooth LE (or USB)--> this server

    BLIND_BRIDGE=ble                    Bluetooth LE (needs the bridge's Bluetooth firmware)
    BLIND_BRIDGE=serial:/dev/cu.usbserial-0001   the bridge's USB console (works with the
                                        current firmware; COM5 etc. on Windows)
    BLIND_BRIDGE_DEVICE=kria-01         dashboard device the states belong to (must be registered)
    BLIND_BRIDGE_NAME=KRIA-BRIDGE       Bluetooth name of the bridge
    BLIND_BRIDGE_ADDRESS=...            optional: Bluetooth address (macOS: a UUID) if the name isn't found

Only the state name crosses the link, and only (device_id, state, prev_state, ts) is stored,
so the privacy boundary is the same as for a Wi-Fi device.

Bridge states -> dashboard states (the database accepts only IDLE, FALLING, LAYING, ALERT):
    IDLE -> IDLE, FALLING -> FALLING, LYING -> LAYING, ALERT -> ALERT,
    RECOVERY -> IDLE  (the person got up; same as the simulator's ALERT -> IDLE)

States are recorded as they arrive. The Kria repeats its state once per second, which is
the heartbeat the server expects. If the bridge, Bluetooth or the Kria goes quiet, nothing is
recorded and the dashboard shows the device offline after BLIND_OFFLINE_AFTER seconds.

The Bluetooth/serial reading runs in a small child process (`python -m app.bridge ...`) so
the Bluetooth library gets its own main thread on every OS and a Bluetooth crash can never
take the web server down. The child prints one line per event; the server applies them.
"""
import asyncio
import os
import re
import subprocess
import sys
import threading
import time

# Must match the bridge firmware (esp32_debug_bridge README, "Bluetooth" section).
NUS_SERVICE = "6e400001-b5a3-f393-e0a9-e50e24dcca9e"   # Nordic UART Service
NUS_TX = "6e400003-b5a3-f393-e0a9-e50e24dcca9e"        # bridge -> laptop, notify
DEFAULT_NAME = "KRIA-BRIDGE"

BRIDGE_TO_SERVER = {
    "IDLE": "IDLE",
    "FALLING": "FALLING",
    "LYING": "LAYING",
    "LAYING": "LAYING",
    "ALERT": "ALERT",
    "RECOVERY": "IDLE",
}

# Bluetooth payload: "STATE LYING\n"
STATE_LINE = re.compile(r"^STATE\s+([A-Z_]+)\s*$")
# Bridge USB console (status_display.c): "[display] 0xA4 -> LYING" or "[display] NO_FALL -> IDLE"
CONSOLE_LINE = re.compile(r"\[display\]\s+\S+\s+->\s+([A-Z_]+)\b")


def parse_bridge_state(line):
    """The bridge's state name in one line of bridge output, or None."""
    m = STATE_LINE.match(line) or CONSOLE_LINE.search(line)
    return m.group(1) if m else None


class LineAssembler:
    """Turns arbitrary byte chunks into text lines. Raw state bytes and other junk are harmless."""

    def __init__(self, limit=512):
        self.buffer = bytearray()
        self.limit = limit

    def feed(self, data):
        self.buffer.extend(data)
        lines = []
        while True:
            i = self.buffer.find(b"\n")
            if i < 0:
                break
            raw = bytes(self.buffer[:i])
            del self.buffer[:i + 1]
            lines.append(raw.decode("ascii", errors="replace").strip("\r \t"))
        if len(self.buffer) > self.limit:
            self.buffer.clear()
        return lines


def parse_mode(value):
    """'ble' -> ('ble', None); 'serial:COM5' -> ('serial', 'COM5'); off/empty -> None."""
    value = (value or "").strip()
    if not value or value.lower() in ("0", "off", "none", "false"):
        return None
    if value.lower() == "ble":
        return ("ble", None)
    if value.lower().startswith("serial:") and len(value) > 7:
        return ("serial", value[7:])
    raise ValueError(f"BLIND_BRIDGE must be 'ble' or 'serial:<port>', not {value!r}")


# =============================================================================== server side

class BridgeRunner:
    """Runs the reader child process and applies its states to one dashboard device."""

    RESTART_DELAY = 3

    def __init__(self, mode, port, device_id, apply_state, name=DEFAULT_NAME, address=None):
        self.mode, self.port, self.device_id = mode, port, device_id
        self.apply_state = apply_state          # callable(device_id, epoch, seq, state) -> dict
        self.name, self.address = name, address
        self.epoch = int(time.time()) % 2**31   # newer than any earlier run, like esp32_sim.py
        self.seq = 0
        self.stop_event = threading.Event()
        self.proc = None
        self.lock = threading.Lock()
        self._status = {"enabled": True, "mode": mode, "port": port, "device_id": device_id,
                        "link": "starting", "detail": "", "last_bridge_state": None,
                        "last_state": None, "last_frame_at": None, "frames": 0}
        self._last_error = 0.0
        self._unknown = set()

    # -- public
    def start(self):
        threading.Thread(target=self._run, name="bridge", daemon=True).start()

    def stop(self):
        self.stop_event.set()
        p = self.proc
        if p and p.poll() is None:
            p.terminate()
            try:
                p.wait(timeout=3)
            except subprocess.TimeoutExpired:
                p.kill()

    def status(self):
        with self.lock:
            return dict(self._status)

    # -- internals
    def _set(self, **kw):
        with self.lock:
            self._status.update(kw)

    def _command(self):
        cmd = [sys.executable, "-u", "-m", "app.bridge"]
        if self.mode == "serial":
            cmd += ["--serial", self.port]
        else:
            cmd += ["--ble", "--name", self.name] + (["--address", self.address] if self.address else [])
        return cmd

    def _run(self):
        server_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        where = self.port if self.mode == "serial" else f"Bluetooth '{self.address or self.name}'"
        print(f"[bridge] Listening on {where} for device '{self.device_id}'.", flush=True)
        while not self.stop_event.is_set():
            try:
                # stdin is a pipe the child watches: if this server dies, the child exits too.
                self.proc = subprocess.Popen(self._command(), cwd=server_dir, stdin=subprocess.PIPE,
                                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                             text=True, bufsize=1)
                for line in self.proc.stdout:
                    self._handle(line.strip())
                self.proc.wait()
            except Exception as exc:
                self._report(f"reader failed to start: {exc}")
            if not self.stop_event.is_set():
                self._set(link="error", detail="reader stopped; restarting")
                self.stop_event.wait(self.RESTART_DELAY)

    def _handle(self, line):
        if line.startswith("LINK "):
            _, link, *rest = line.split(" ", 2)
            detail = rest[0] if rest else ""
            with self.lock:
                changed = (self._status["link"], self._status["detail"]) != (link, detail)
                self._status.update(link=link, detail=detail)
            if changed:   # the reader repeats "searching" every scan; print it once
                print(f"[bridge] {link}: {detail}" if detail else f"[bridge] {link}", flush=True)
            return
        state = parse_bridge_state(line)
        if state is None:
            if line:
                print(f"[bridge] {line}", flush=True)   # reader messages (errors, missing packages)
            return
        mapped = BRIDGE_TO_SERVER.get(state)
        if mapped is None:
            if state not in self._unknown:
                self._unknown.add(state)
                print(f"[bridge] ignoring unknown bridge state '{state}'", flush=True)
            return
        seq = self.seq
        self.seq += 1
        try:
            result = self.apply_state(self.device_id, self.epoch, seq, mapped)
        except Exception as exc:   # database down etc.: keep listening
            self._report(f"could not record state: {exc}")
            return
        if result.get("unknown_device"):
            self._report(f"device '{self.device_id}' is not registered "
                         f"(python manage.py add-device {self.device_id} \"<room name>\")")
            return
        with self.lock:
            self._status.update(last_bridge_state=state, last_state=mapped,
                                last_frame_at=time.time(), frames=self._status["frames"] + 1)
        if result.get("transition"):
            note = "" if state == mapped else f" (bridge: {state})"
            print(f"[bridge] {self.device_id} -> {mapped}{note}", flush=True)

    def _report(self, message):
        now = time.monotonic()
        self._set(detail=message)
        if now - self._last_error > 10:
            self._last_error = now
            print(f"[bridge] {message}", flush=True)


def start_from_env(apply_state):
    """Start the bridge listener if BLIND_BRIDGE is set. Returns the runner or None."""
    mode = parse_mode(os.environ.get("BLIND_BRIDGE"))
    if mode is None:
        return None
    runner = BridgeRunner(mode[0], mode[1],
                          device_id=os.environ.get("BLIND_BRIDGE_DEVICE", "kria-01"),
                          apply_state=apply_state,
                          name=os.environ.get("BLIND_BRIDGE_NAME", DEFAULT_NAME),
                          address=os.environ.get("BLIND_BRIDGE_ADDRESS") or None)
    runner.start()
    return runner


# =============================================================================== reader process
# python -m app.bridge --ble [--name N] [--address A]  |  python -m app.bridge --serial PORT
# Prints "STATE <NAME>" per state and "LINK <connected|searching|error> <detail>" on changes.

def _emit(line):
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


def _exit_with_parent():
    def watch():
        try:
            sys.stdin.read()          # returns when the server closes the pipe or dies
        finally:
            os._exit(0)
    threading.Thread(target=watch, daemon=True).start()


def _state_emitter():
    assembler = LineAssembler()

    def handle(data):
        for line in assembler.feed(data):
            state = parse_bridge_state(line)
            if state:
                _emit(f"STATE {state}")

    return handle


async def _read_ble(name, address):
    try:
        from bleak import BleakClient, BleakScanner
    except ImportError:
        _emit("LINK error the 'bleak' package is missing: pip install bleak")
        await asyncio.sleep(3600)
        return

    handle = _state_emitter()

    def matches(device, adv):
        if device.name == name or adv.local_name == name:
            return True
        return NUS_SERVICE in [u.lower() for u in (adv.service_uuids or [])]

    while True:
        try:
            _emit(f"LINK searching for {address or name}")
            if address:
                device = await BleakScanner.find_device_by_address(address, timeout=10)
            else:
                device = await BleakScanner.find_device_by_filter(matches, timeout=10)
            if device is None:
                continue
            lost = asyncio.Event()
            async with BleakClient(device, disconnected_callback=lambda _c: lost.set()) as client:
                await client.start_notify(NUS_TX, lambda _ch, data: handle(bytes(data)))
                _emit(f"LINK connected {device.name or '?'} ({device.address})")
                await lost.wait()
            _emit("LINK searching bridge disconnected")
        except Exception as exc:   # Bluetooth off, out of range, dropped during setup
            _emit(f"LINK error Bluetooth: {exc}")
            await asyncio.sleep(3)


def _read_serial(port_name, baud=115200):
    try:
        import serial
    except ImportError:
        _emit("LINK error the 'pyserial' package is missing: pip install pyserial")
        time.sleep(3600)
        return
    handle = _state_emitter()
    while True:
        try:
            # DTR/RTS off before opening, as in the ESP32 project's tools: avoids resetting the bridge.
            port = serial.Serial(port=None, baudrate=baud, timeout=0.5,
                                 rtscts=False, dsrdtr=False, xonxoff=False)
            port.dtr = False
            port.rts = False
            port.port = port_name
            port.open()
            with port:
                _emit(f"LINK connected {port_name} at {baud} baud")
                while True:
                    data = port.read(256)
                    if data:
                        handle(data)
        except serial.SerialException as exc:
            _emit(f"LINK error serial: {exc}")
            time.sleep(2)


def _reader_main(argv):
    import argparse
    p = argparse.ArgumentParser(prog="python -m app.bridge")
    src = p.add_mutually_exclusive_group(required=True)
    src.add_argument("--ble", action="store_true")
    src.add_argument("--serial", metavar="PORT")
    p.add_argument("--name", default=DEFAULT_NAME)
    p.add_argument("--address")
    p.add_argument("--baud", type=int, default=115200)
    a = p.parse_args(argv)
    _exit_with_parent()
    try:
        if a.serial:
            _read_serial(a.serial, a.baud)
        else:
            asyncio.run(_read_ble(a.name, a.address))
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(_reader_main(sys.argv[1:]))
