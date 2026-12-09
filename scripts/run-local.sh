#!/usr/bin/env bash
# 一键本地启动会后回访双屏沟通工具（使用容器预装 Python 3.12，仅标准库）。
set -euo pipefail
cd "$(dirname "$0")/.."

PY="${PYTHON_BIN:-}"
if [ -z "$PY" ]; then
  if [ -x /opt/python-3.12/bin/python3 ]; then
    PY=/opt/python-3.12/bin/python3
  else
    PY=python3
  fi
fi

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8080}"

# 始终从可重建源码 src/ 同步 dist/，保证发布版与源码一致。
"$PY" build.py

echo "启动会后回访双屏沟通工具: http://${HOST}:${PORT}/"
echo "  本人回看屏: http://${HOST}:${PORT}/"
echo "  搭档屏:     http://${HOST}:${PORT}/?peer（同一会话中打开即可收到引用）"
exec "$PY" lab.py dist --host "$HOST" --port "$PORT" "$@"
