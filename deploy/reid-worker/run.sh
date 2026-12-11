#!/usr/bin/env bash
#
# reid-worker 进程管理（无 sudo，用户态）
#
#   ./run.sh start      后台启动（setsid + nohup，写 pidfile）
#   ./run.sh stop       优雅停止（SIGTERM，必要时 SIGKILL）
#   ./run.sh restart
#   ./run.sh status
#   ./run.sh foreground 前台运行（调试用）
#   ./run.sh logs       跟踪日志
#
# 用 pidfile 而不是 pkill：按名字匹配 node 进程很容易误伤机器上其它服务
# （这台机器还有 vscode-server / openclaw 等一堆 node 进程）。

set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
# 默认放到项目内：<repo>/reid-data（run.sh 在 deploy/reid-worker 下）
DATA_DIR="${REID_DATA_DIR:-$(cd "$HERE/../.." && pwd)/reid-data}"
PID_FILE="$DATA_DIR/worker.pid"
LOG_FILE="$DATA_DIR/logs/worker.log"
ENV_FILE="${REID_ENV_FILE:-$HOME/.config/reid-worker/env}"
NODE_BIN="${REID_NODE_BIN:-$(command -v node)}"

mkdir -p "$DATA_DIR/logs"

load_env() {
  # env 文件可能是 TCB CLI 的 `Key = value` 格式（不能直接 source），
  # 这里只挑出 `KEY=value` 形式的行来 export；其余交给 Node 侧 lib/env.js 解析。
  if [ -f "$ENV_FILE" ]; then
    while IFS= read -r line; do
      case "$line" in
        ''|\#*) continue ;;
      esac
      if printf '%s' "$line" | grep -qE '^[A-Za-z_][A-Za-z0-9_]*='; then
        export "${line?}"
      fi
    done < "$ENV_FILE"
  fi
}

is_running() {
  [ -f "$PID_FILE" ] || return 1
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null
}

cmd_start() {
  if is_running; then
    echo "已在运行 (pid=$(cat "$PID_FILE"))"
    return 0
  fi
  load_env
  cd "$HERE" || exit 1
  setsid nohup "$NODE_BIN" index.js >> "$LOG_FILE" 2>&1 < /dev/null &
  local pid=$!
  echo "$pid" > "$PID_FILE"
  sleep 3
  if kill -0 "$pid" 2>/dev/null; then
    echo "已启动 (pid=$pid, log=$LOG_FILE)"
  else
    echo "启动失败，最后 30 行日志："
    tail -30 "$LOG_FILE"
    rm -f "$PID_FILE"
    return 1
  fi
}

cmd_stop() {
  if ! is_running; then
    echo "未在运行"
    rm -f "$PID_FILE"
    return 0
  fi
  local pid
  pid="$(cat "$PID_FILE")"
  echo "停止中 (pid=$pid)…"
  kill -TERM "$pid" 2>/dev/null
  # 给正在跑的任务留时间收尾（build_index 可能 5–10s），
  # 太短会走 SIGKILL，任务租约要等过期才能被别人接手
  for _ in $(seq 1 60); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.5
  done
  if kill -0 "$pid" 2>/dev/null; then
    echo "SIGTERM 未退出，强制 SIGKILL"
    kill -9 "$pid" 2>/dev/null
  fi
  rm -f "$PID_FILE"
  echo "已停止"
}

cmd_status() {
  if is_running; then
    echo "运行中 (pid=$(cat "$PID_FILE"))"
  else
    echo "未运行"
    return 1
  fi
}

cmd_foreground() {
  load_env
  cd "$HERE" || exit 1
  exec "$NODE_BIN" index.js
}

case "${1:-status}" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  restart) cmd_stop; cmd_start ;;
  status) cmd_status ;;
  foreground|fg) cmd_foreground ;;
  logs) tail -f "$LOG_FILE" ;;
  *)
    echo "用法: $0 {start|stop|restart|status|foreground|logs}"
    exit 2
    ;;
esac
