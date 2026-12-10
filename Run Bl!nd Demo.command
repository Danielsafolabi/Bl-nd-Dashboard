#!/bin/bash
# Bl!nd demo launcher - double-click to run.
# Starts the demo server, opens the dashboard, then gives you a menu of demos.

cd "$(dirname "$0")" || exit 1
ROOT="$(pwd)"
URL="http://localhost:8000"

bold() { printf "\033[1m%s\033[0m\n" "$1"; }
say()  { printf "\033[36m  SAY: %s\033[0m\n" "$1"; }

# --- 1. Python environment -------------------------------------------------
if [ ! -d .venv ]; then
  bold "First run: creating Python environment..."
  python3 -m venv .venv
fi
source .venv/bin/activate
pip install -q -r server/requirements.txt

# --- 2. Build the latest dashboard ------------------------------------------
bold "Building dashboard..."
( cd web && { [ -d node_modules ] || npm install --silent; } && npm run build --silent ) \
  || { bold "Dashboard build failed - scroll up for the error."; read -r -p "Press Enter to close"; exit 1; }

# --- 3. Free port 8000 (an old server there causes 401 errors) ---------------
OLD=$(lsof -ti tcp:8000)
if [ -n "$OLD" ]; then
  bold "Stopping old server on port 8000..."
  kill $OLD 2>/dev/null; sleep 1
fi

# --- 4. Pick database --------------------------------------------------------
REAL=""
read -r -p "Use REAL MongoDB so you can open it in Compass? (y/N) " yn
if [[ "$yn" =~ ^[Yy] ]]; then
  REAL="--real"
  if ! python -c "from pymongo import MongoClient; MongoClient(serverSelectionTimeoutMS=1500).admin.command('ping')" 2>/dev/null; then
    bold "MongoDB not running - starting it with Docker..."
    docker compose up -d || { bold "Couldn't start MongoDB. Open Docker Desktop first (or run: brew services start mongodb-community)."; read -r -p "Press Enter to close"; exit 1; }
    sleep 3
  fi
  bold "Compass: connect to mongodb://localhost:27017  ->  database 'blind'"
fi

# --- 5. Start server --------------------------------------------------------
python tools/demo_server.py $REAL > /tmp/blind_server.log 2>&1 &
SERVER=$!
SIM=""
cleanup() { kill $SIM $SERVER 2>/dev/null; echo; bold "Demo stopped."; }
trap cleanup EXIT

for i in $(seq 1 20); do
  curl -s "$URL/api/health" >/dev/null && break
  sleep 0.5
done
open "$URL"

stop_sim() { [ -n "$SIM" ] && kill $SIM 2>/dev/null; SIM=""; }
run_sim() {  # $1 device, $2 key, $3 scenario, $4 extra args
  python tools/esp32_sim.py --device "$1" --key "$2" --scenario "$3" --speed 2 $4 > /tmp/blind_sim_$1.log 2>&1 &
  SIM="$SIM $!"
}
post() {  # $1 key, $2 body
  curl -s -o /dev/null -w "  -> HTTP %{http_code}\n" -X POST "$URL/api/device/kria-01/state" \
    -H "Authorization: Bearer $1" -H "Content-Type: application/json" -d "$2"
}

clear
while true; do
  echo
  bold "=========== Bl!nd demo ==========="
  echo "  Log in on the browser: nurse / testpass123"
  echo
  echo "  1) Fall              (room 1 falls, alert fires ~10s in)"
  echo "  2) False fall        (person gets back up, no alert)"
  echo "  3) Two rooms fall    (both rooms at once)"
  echo "  4) Fall on bad wifi  (30% of frames dropped)"
  echo "  5) Keep rooms online (idle heartbeat, no fall)"
  echo "  6) Stop camera       (rooms go offline after ~5s)"
  echo "  --- privacy ---"
  echo "  7) Try to send an IMAGE   (2 tricks, both 422)"
  echo "  8) Fake camera, wrong key (rejected, 401)"
  echo "  9) Open privacy report    (/api/privacy)"
  echo "  0) Open raw stored events (/api/events)"
  [ -n "$REAL" ] && echo "  r) Show 30-day retention   (straight from MongoDB)"
  echo "  q) Quit"
  read -r -p "> " c
  case "$c" in
    1) stop_sim; run_sim kria-01 key-kria-01 fall
       say "The Kria sees the fall but waits, in case they get up. Then it alerts.";;
    2) stop_sim; run_sim kria-01 key-kria-01 false_fall
       say "They got back up, so no nurse gets paged. No false alarms.";;
    3) stop_sim; run_sim kria-01 key-kria-01 fall; run_sim kria-02 key-kria-02 fall
       say "Two rooms at once: the oldest alert is listed first.";;
    4) stop_sim; run_sim kria-01 key-kria-01 fall "--loss 0.3"
       say "30% of frames are lost and the alert still arrives.";;
    5) stop_sim; run_sim kria-01 key-kria-01 idle "--seconds 600"; run_sim kria-02 key-kria-02 idle "--seconds 600"
       say "Each camera sends one tiny heartbeat a second.";;
    6) stop_sim
       say "If a camera dies, staff see it. Silence is never 'all clear'.";;
    7) echo '  Attempt 1 - extra field:      {"epoch":1,"seq":1,"state":"IDLE","image":"/9j/4AAQ..."}'
       post key-kria-01 '{"epoch":1,"seq":1,"state":"IDLE","image":"/9j/4AAQSkZJRgABAQ"}'
       echo '  Attempt 2 - image AS a string: {"epoch":1,"seq":1,"state":"/9j/4AAQ..."}'
       post key-kria-01 '{"epoch":1,"seq":1,"state":"/9j/4AAQSkZJRgABAQ"}'
       say "Valid key, but no extra fields, and state must be one of 4 words. There's nowhere for an image to go.";;
    8) echo '  Sending a normal frame with key "hacker"'
       post hacker '{"epoch":1,"seq":1,"state":"IDLE"}'
       say "Every camera has its own key; the server only stores a hash of it.";;
    9) open "$URL/api/privacy"
       say "This is read straight from the rules the database enforces. 30-day auto-delete.";;
    0) open "$URL/api/events?limit=5"
       say "This is a whole fall record: a state and a timestamp. Nothing to leak.";;
    r|R) python -c "
from pymongo import MongoClient
i = MongoClient()['blind'].events.index_information()['ttl_ts']
s = i['expireAfterSeconds']
print(f'  events.ttl_ts: expireAfterSeconds = {s}  ->  {s/86400:g} days')"
       say "MongoDB itself deletes every event older than 30 days. No script, no one has to remember.";;
    q|Q) exit 0;;
    *) echo "  Pick 0-9 or q";;
  esac
done
