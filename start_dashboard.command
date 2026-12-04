#!/bin/bash
# Starts the Bl!nd demo dashboard (in-memory database) and listens for the ESP32 debug
# bridge over Bluetooth. Double-click to run. Close this window or press Ctrl+C to stop.
cd "$(dirname "$0")" || exit 1

VENV="$HOME/blind-venv"
if [ ! -x "$VENV/bin/python" ]; then
    echo "Creating the Python environment in $VENV ..."
    python3 -m venv "$VENV" || { echo "python3 not found"; read -r; exit 1; }
fi
source "$VENV/bin/activate"

if ! python -c "import fastapi, uvicorn, mongomock, bleak, serial" 2>/dev/null; then
    echo "Installing server packages ..."
    pip install -q -r server/requirements.txt || { echo "pip install failed"; read -r; exit 1; }
fi

if [ ! -f web/dist/index.html ]; then
    echo "Building the dashboard web page ..."
    (cd web && npm install && npm run build) || { echo "web build failed"; read -r; exit 1; }
fi

if lsof -nP -iTCP:8000 -sTCP:LISTEN >/dev/null 2>&1; then
    echo "Something is already running on port 8000 (probably the dashboard). Opening it."
    open "http://localhost:8000"
    read -r -p "Press Enter to close this window."
    exit 0
fi

echo
echo "Bl!nd dashboard: http://localhost:8000   (login: nurse / testpass123)"
echo "ESP32 bridge: Bluetooth (KRIA-BRIDGE). Close this window or press Ctrl+C to stop."
echo
(sleep 4; open "http://localhost:8000") &
BLIND_BRIDGE=ble python tools/demo_server.py
