#!/usr/bin/env bash
# 在 CI 里跑一轮完整流水线：起 api、起 web、让 worker 跑一段时间、然后停掉 worker。
# api 和 web 故意**不**在这里退出：下一步导出静态站点还要读它们。
# 由工作流末尾的「停止服务」步骤按 .run/*.pid 收尾。

set -euo pipefail

MINUTES="${WORKER_MINUTES:-45}"
WAIT_TRIES="${WAIT_TRIES:-90}"
RUN_DIR=".run"
DATA_DIR="${AIHOT_DATA_DIR:-.data}"

mkdir -p "$RUN_DIR" "$DATA_DIR"

wait_for() {
  local url="$1" name="$2"
  for ((i = 1; i <= WAIT_TRIES; i++)); do
    if curl -fsS --max-time 5 "$url" >/dev/null 2>&1; then
      echo "✓ ${name} 已就绪"
      return 0
    fi
    sleep 2
  done
  echo "::error::${name} 没有就绪：${url}"
  return 1
}

echo "== 启动 api =="
nohup node apps/api/src/main.ts >api.log 2>&1 &
echo $! >"$RUN_DIR/api.pid"
wait_for "http://127.0.0.1:3001/api/health" "api"

echo "== 启动 web =="
nohup node apps/web/server.ts >web.log 2>&1 &
echo $! >"$RUN_DIR/web.pid"
wait_for "http://127.0.0.1:3000/" "web"

echo "== 启动 worker，最多 ${MINUTES} 分钟 =="
set +e
timeout --signal=TERM --kill-after=560s "${MINUTES}m" node apps/worker/src/main.ts 2>&1 | tee worker.log
worker_status="${PIPESTATUS[0]}"
set -e

# 124 = 到点被 timeout 停掉（正常）；0 = 自己退出；143 = 收到 TERM 后正常收尾。
case "$worker_status" in
  0 | 124 | 143)
    echo "✓ worker 结束（code=${worker_status}）"
    ;;
  *)
    echo "::error::worker 异常退出：${worker_status}"
    tail -n 80 worker.log || true
    exit "$worker_status"
    ;;
esac
