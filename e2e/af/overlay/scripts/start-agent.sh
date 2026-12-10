#!/usr/bin/env bash
# [dsh-overlay] 启动单个被测 dsh 实例。契约与上游 agent-framework/e2e/scripts/start-agent.sh 一致：
# 用法 <name> <port>、共享变量经环境透传覆盖 / 未注入时回读 .runtime/env.json、端口清场、
# .runtime/agent-<name>.pid、.runtime/logs/agent-<name>.log、/health 就绪轮询（90s）。
# 供 env-up.sh 首次拉起与 spec 内副实例（MEM/RD/FW3/MOD7）及 R4 kill 用例 retry 重建复用。
# 与上游的唯一差异：被测进程 = dsh --profile oaf-web，pid 即 node 服务进程本体
# （R4 SIGKILL / afterAll kill 作用于服务进程而非包装器）。
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)

NAME="${1:?用法: start-agent.sh <name> <port>}"
PORT="${2:?用法: start-agent.sh <name> <port>}"
LLM_MOCK_PORT="${LLM_MOCK_PORT:-18081}"
SANDBOX_ENABLED="${SANDBOX_ENABLED:-false}"
SANDBOX_MOCK_PORT="${SANDBOX_MOCK_PORT:-8090}"
BENCH_MCP_PORT="${BENCH_MCP_PORT:-18082}"
MANAGEMENT_SERVER_PORT="${MANAGEMENT_SERVER_PORT:-$((PORT + 100))}"

RUNTIME="$ROOT/.runtime"
LOGS="$RUNTIME/logs"
AGENT_CFG="${E2E_AGENT_CONFIG_DIR:-$RUNTIME/agent-config}"

# dsh 仓库根：显式 env 优先，缺省读 sync.sh 写下的标记文件
DSH_ROOT="${DSH_ROOT:-$(cat "$ROOT/../.dsh-root" 2>/dev/null || true)}"
[ -n "$DSH_ROOT" ] && [ -f "$DSH_ROOT/node_modules/@deepseek-ai/dsh/lib/bin.js" ] || {
  echo "未找到 dsh 运行时（先执行 agent-framework-dsh 的 make install 与 e2e/af/sync.sh）"; exit 1; }
# dsh 独占库：连接与凭据沿用 MYSQL_URL，仅库名换成 dsh 自己的（Java 与 dsh 不可共库）
DSH_DB_NAME="${DSH_DB_NAME:-agent_framework_dsh}"

# env.json 回读：只填「环境变量未注入」的键（显式 env 仍最优先）
if [ -f "$RUNTIME/env.json" ] && command -v node >/dev/null 2>&1; then
  jget() { node -e "try{const j=JSON.parse(require('fs').readFileSync(process.argv[2],'utf8'));const v=j[process.argv[1]];if(v!=null&&v!=='')console.log(v)}catch{}" "$1" "$RUNTIME/env.json"; }
  : "${MYSQL_URL:=$(jget mysqlUrl)}"
  : "${MYSQL_USER:=$(jget mysqlUser)}"
  : "${MYSQL_PASS:=$(jget mysqlPass)}"
  : "${REDIS_URL:=$(jget redisUrl)}"
fi
MYSQL_URL="${MYSQL_URL:-jdbc:mysql://127.0.0.1:3306/agent_framework_e2e}"
MYSQL_USER="${MYSQL_USER:-e2e}"
MYSQL_PASS="${MYSQL_PASS:-e2e-pass}"
REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
DSH_JDBC_URL="$(printf '%s' "$MYSQL_URL" | sed -E "s#^(jdbc:mysql://[^/]+)/[^?]*(\?.*)?\$#\1/${DSH_DB_NAME}\2#")"

[ -d "$AGENT_CFG" ] || { echo "未找到 $AGENT_CFG（先 env-up.sh 渲染配置）"; exit 1; }
mkdir -p "$LOGS"

# 端口清场（同 env-up 第 0 步语义）：陈旧实例会让新进程绑定失败且难以察觉
PIDS=$(ss -ltnp 2>/dev/null | grep ":${PORT} " | grep -oP 'pid=\K[0-9]+' | sort -u || true)
for p in $PIDS; do kill -9 "$p" 2>/dev/null || true; done
sleep 1

# 每实例独立 DSH_HOME（profiles 软链到仓库的 profiles；多实例同机并行不共享日志/存储目录）
DSH_HOME_DIR="$RUNTIME/dsh-home-$NAME"
mkdir -p "$DSH_HOME_DIR"
rm -rf "$DSH_HOME_DIR/profiles"
ln -s "$DSH_ROOT/profiles" "$DSH_HOME_DIR/profiles"

cd "$DSH_ROOT"
LLM_BASE_URL="http://127.0.0.1:${LLM_MOCK_PORT}/v1" \
LLM_API_KEY="e2e-dummy" LLM_MODEL_ID="e2e-mock-model" \
CHECKPOINT_JDBC_URL="$DSH_JDBC_URL" CHECKPOINT_USERNAME="$MYSQL_USER" CHECKPOINT_PASSWORD="$MYSQL_PASS" \
AGENT_REDIS_URL="$REDIS_URL" \
AGENT_CONFIG_DIR="$AGENT_CFG" \
SERVER_PORT="$PORT" SERVER_HOST="127.0.0.1" MANAGEMENT_SERVER_PORT="$MANAGEMENT_SERVER_PORT" \
FILE_STORAGE_TYPE=local FILE_STORAGE_LOCAL_DIR="$RUNTIME/files" OAF_FILES_DIR="$RUNTIME/files" \
FILE_EXTERNAL_URL_PREFIXES="http://127.0.0.1:${BENCH_MCP_PORT}" \
AGENT_CLEANUP_TURN_LEASE_TTL_SECONDS=15 AGENT_CLEANUP_TURN_LEASE_RENEW_SECONDS=5 \
SANDBOX_ENABLED="$SANDBOX_ENABLED" OPENSANDBOX_SERVER_URL="127.0.0.1:${SANDBOX_MOCK_PORT}" OPENSANDBOX_API_KEY="e2e-placeholder" \
SANDBOX_GUARD_LEASE_SECONDS="${SANDBOX_GUARD_LEASE_SECONDS:-900}" \
SANDBOX_LIFECYCLE_ENABLED="${SANDBOX_LIFECYCLE_ENABLED:-true}" SANDBOX_USER_QUOTA="${SANDBOX_USER_QUOTA:-5}" \
SANDBOX_TIMEOUT_MINUTES="${SANDBOX_TIMEOUT_MINUTES:-1}" SANDBOX_RENEW_INTERVAL_SECONDS="${SANDBOX_RENEW_INTERVAL_SECONDS:-3}" \
SANDBOX_CONFIRM_HOLD_MINUTES="${SANDBOX_CONFIRM_HOLD_MINUTES:-1}" SANDBOX_POOL_REF="${SANDBOX_POOL_REF:-}" \
SANDBOX_LIFECYCLE_E2E_HOOKS="${SANDBOX_LIFECYCLE_E2E_HOOKS:-false}" \
AGENT_SERVICE_K8S_NAME="${AGENT_SERVICE_K8S_NAME:-oaf-e2e-agent}" \
SANDBOX_SESSION_AGENT_ISOLATION="${SANDBOX_SESSION_AGENT_ISOLATION:-true}" \
AGENT_AGUI_ENABLED="${AGENT_AGUI_ENABLED:-false}" \
AGENT_JVM_OPTS="${AGENT_JVM_OPTS:-}" \
DSH_HOME="$DSH_HOME_DIR" \
node "$DSH_ROOT/node_modules/@deepseek-ai/dsh/lib/bin.js" --profile oaf-web > "$LOGS/agent-$NAME.log" 2>&1 &
echo $! > "$RUNTIME/agent-$NAME.pid"
"$ROOT/scripts/wait-ready.sh" "http://127.0.0.1:${PORT}/health" 90 "agent-$NAME" || {
  echo "[start-agent] agent-$NAME 启动失败，日志尾部：" >&2
  tail -30 "$LOGS/agent-$NAME.log" >&2
  exit 1
}
echo "[start-agent] agent-$NAME(port=$PORT) 就绪"
