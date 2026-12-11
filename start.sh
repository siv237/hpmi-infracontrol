#!/usr/bin/env bash
# Launch the iRMC Viewer bridge server.
#   - Loads .env (if present) for PORT or overrides.
#   - Installs deps on first run (no node_modules).
#   - Kills any previous instance on PORT first (no EADDRINUSE).
#   - Output is mirrored to logs/server-<timestamp>.log (live pin logs/server.log)
#     so runtime issues are easy to inspect:  tail -f logs/server.log
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

help() {
  cat <<'EOF'
Launch the iRMC Viewer bridge server.

Usage:
  ./start.sh [--help]
  ./start.sh [--debug] [--port N]

Options:
  -h, --help     Show this help and exit.
  -d, --debug    Enable diagnostics: logs every InformVesaMode / resolution
                 change (including the boot text mode) as [irmc]/[dbg] lines.
                 Useful to trace resolution switching.
  -p, --port N   Listen on port N (default: PORT env or 1845).
  --log-dir DIR  Where to write logs/ (default: ./logs).

Env vars also accepted: PORT, LOG_DIR, IRMC_DEBUG (export IRMC_DEBUG=1).
EOF
  exit 0
}

DEBUG=0
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) help ;;
    -d|--debug) DEBUG=1 ;;
    -p|--port) PORT="$2"; shift ;;
    --log-dir) LOG_DIR="$2"; shift ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done

if [ -f .env ]; then
  set -a
  . ./.env
  set +a
fi

PORT="${PORT:-1845}"
export IRMC_DEBUG="$([ "$DEBUG" = 1 ] || [ "${IRMC_DEBUG:-0}" = 1 ] && echo 1 || echo 0)"

# Проект требует Node 24 (.nvmrc): нативный better-sqlite3 собран под ABI Node 24.
# На dev-машине предпочитаем локально скачанный Node 24 (.cache/node24, вне git).
NODE24_BIN=""
for d in "$SCRIPT_DIR"/.cache/node24/node-v24.*-linux-x64/bin; do
  [ -d "$d" ] && NODE24_BIN="$d" && break
done
if [ -n "$NODE24_BIN" ]; then export PATH="$NODE24_BIN:$PATH"; fi
NODE_MAJOR="$(node -v 2>/dev/null | sed 's/^v\([0-9]*\).*/\1/' || true)"
if [ "${NODE_MAJOR:-0}" != "24" ]; then
  echo "ВНИМАНИЕ: node $(node -v 2>/dev/null || echo 'не найден'), проект требует 24.x (.nvmrc); нативный better-sqlite3 может не загрузиться." >&2
fi

if [ ! -d node_modules ]; then
  echo "node_modules missing -> npm install"
  npm install
fi

# Free the port if something is already bound to it (a stale/other instance).
# СНАЧАЛА штатно просим остановиться (TERM -> bye(): закрытие сессий iRMC,
# освобождение KVM-слотов), и лишь если не встало — жёстко добиваем.
# fuser -k без TERM = SIGKILL: BMC не получает KVM_DISCONNECT, слоты висят.
if ss -ltn 2>/dev/null | awk '{print $4}' | grep -q ":${PORT}\$"; then
  echo "Port ${PORT} is busy -> TERM the old instance (graceful session close)"
  OLD_PIDS="$(ss -ltnp "sport = :${PORT}" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u || true)"
  # shellcheck disable=SC2086
  for p in $OLD_PIDS; do kill -TERM "$p" 2>/dev/null || true; done
  for _ in $(seq 1 60); do
    ss -ltn 2>/dev/null | awk '{print $4}' | grep -q ":${PORT}\$" || break
    sleep 0.25
  done
  if ss -ltn 2>/dev/null | awk '{print $4}' | grep -q ":${PORT}\$"; then
    echo "Old instance ignored TERM -> SIGKILL"
    fuser -k "${PORT}/tcp" 2>/dev/null || true
    sleep 1
  fi
fi

LOG_DIR="${LOG_DIR:-$SCRIPT_DIR/logs}"
mkdir -p "$LOG_DIR"
TS="$(date +%Y%m%d-%H%M%S)"
LOG_FILE="$LOG_DIR/server-$TS.log"
ln -sfn "$LOG_FILE" "$LOG_DIR/server.log"

echo "Starting iRMC Viewer bridge on ${PORT} (Ctrl-C to stop)."
[ "$IRMC_DEBUG" = 1 ] && echo "Debug logging: ON (resolution/mode changes)"
echo "Log: ${LOG_FILE} (live tail: tail -f ${LOG_DIR}/server.log)"

# tee: keep output visible in the terminal AND append to the file.
# Node lives in a background pipeline so the shell can FORWARD SIGTERM/SIGINT
# to it: systemd talks to start.sh (MainPID=bash) only; without forwarding
# node gets SIGKILL after TimeoutStopSec and never sends ClientDisconnect
# (0xd8) to iRMC — ghost KVM sessions pile up on the BMC across restarts.
node server/index.js 2>&1 | tee -a "$LOG_FILE" &
PIPE_PIDS="$(jobs -p)"
GOT_SIGNAL=0
fwd_signal() { kill -TERM $PIPE_PIDS 2>/dev/null || true; GOT_SIGNAL=1; }
trap fwd_signal TERM INT
wait $PIPE_PIDS 2>/dev/null || true
# After a forwarded signal, stay alive until children really finish:
# systemd (KillMode=control-group) gives TimeoutStopSec, but if we exit
# first nothing bad happens — node has its own TERM handler and grace.
if [ "$GOT_SIGNAL" = 1 ]; then
  for _ in $(seq 1 50); do
    pgrep -P $$ >/dev/null 2>&1 || break
    sleep 0.2
  done
fi
