#!/bin/sh
# Self-test for dsh-gate.
#
# Modes:
#   ./selftest.sh [--suite]              Run the full isolated offline test suite (default when no --root is given)
#   ./selftest.sh --root <project-dir>   Run foreground status/doctor/build/test/audit against an installed project
#
# Note: run from a normal Terminal (not inside a nested agent Seatbelt sandbox)
# so the daemon can apply its own Seatbelt profile around child processes.
set -eu

GATE_DIR=$(cd -P "$(dirname "$0")" && pwd)
ROOT_ARG=
MODE=auto
while [ $# -gt 0 ]; do
  case "$1" in
    --suite) MODE=suite; shift ;;
    --root) ROOT_ARG=$2; MODE=project; shift 2 ;;
    --root=*) ROOT_ARG=${1#*=}; MODE=project; shift ;;
    -h|--help)
      echo "用法:"
      echo "  selftest.sh [--suite]                 运行完整离线自测套件（无需真实 Xcode/Android 项目）"
      echo "  selftest.sh --root <project-checkout> 对已安装的真实项目执行 status/doctor/build/test/audit"
      exit 0
      ;;
    *) echo "selftest: unknown option: $1" >&2; exit 64 ;;
  esac
done

NODE=${DSH_GATE_NODE:-$(command -v node 2>/dev/null || true)}
[ -n "$NODE" ] || NODE=/opt/homebrew/bin/node
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  echo "dsh-gate: node not found; set DSH_GATE_NODE" >&2
  exit 1
fi

if [ "$MODE" = suite ] || { [ "$MODE" = auto ] && [ -z "$ROOT_ARG" ]; }; then
  exec "$NODE" "$GATE_DIR/test/selftest-suite.mjs"
fi

ROOT=$(cd "$ROOT_ARG" && pwd -P)
DAEMON_PID=
DAEMON_LOG=
cleanup() {
  if [ -n "$DAEMON_PID" ]; then
    kill "$DAEMON_PID" 2>/dev/null || true
    wait "$DAEMON_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

if (cd "$ROOT" && "$GATE_DIR/bin/dsh-gate" status >/dev/null 2>&1); then
  echo "dsh-gate: using the daemon that is already running"
else
  DAEMON_LOG=$(mktemp -t dsh-gate-selftest)
  "$NODE" "$GATE_DIR/daemon/dsh-gate-daemon.mjs" --root "$ROOT" >>"$DAEMON_LOG" 2>&1 &
  DAEMON_PID=$!
  i=0
  while [ "$i" -lt 100 ]; do
    if (cd "$ROOT" && "$GATE_DIR/bin/dsh-gate" status >/dev/null 2>&1); then break; fi
    i=$((i + 1))
    sleep 0.2
  done
  if [ "$i" -ge 100 ]; then
    echo "dsh-gate: daemon did not start; log:" >&2
    cat "$DAEMON_LOG" >&2
    exit 1
  fi
fi

cd "$ROOT"
echo "=== dsh-gate status ==="
"$GATE_DIR/bin/dsh-gate" status
echo "=== dsh-gate doctor ==="
"$GATE_DIR/bin/dsh-gate" doctor || echo "(doctor reported failures; inspect above)"
echo "=== dsh-gate build ==="
"$GATE_DIR/bin/dsh-gate" build
echo "=== dsh-gate test ==="
"$GATE_DIR/bin/dsh-gate" test
echo "=== dsh-gate audit ==="
"$GATE_DIR/bin/dsh-gate" audit --lines 5
echo "dsh-gate: selftest finished"
