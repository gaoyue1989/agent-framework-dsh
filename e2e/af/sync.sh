#!/usr/bin/env bash
# 把钉版上游 AF e2e 套件导出为物化目录（.af-e2e/）并叠加 dsh 覆盖层。
#
# 为什么是「物化 + 覆盖」而不是软链：上游 spec 用 import.meta.url 定位 ../scripts/start-agent.sh
# 拉起副实例（MEM/RD/FW3/MOD7、R4 重建），所以 tests/ 与 scripts/ 必须在同一棵真实目录树里。
# spec/lib/mock/fixtures 逐字节等于钉版 SHA（verify.mjs 校验）；只有 scripts/ 下被覆盖的文件是 dsh 版。
#
# 用法：bash e2e/af/sync.sh            # AF_REPO 缺省为同层克隆的 ../agent-manager（定位见 lib.sh af::repo）
#       AF_REPO=/path/to/agent-manager bash e2e/af/sync.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SHA="$(cat "$HERE/AF_BASELINE")"
DEST="$ROOT/.af-e2e"
# shellcheck source=lib.sh
source "$HERE/lib.sh"

AF_REPO="$(af::repo)"

git -C "$AF_REPO" rev-parse --git-dir >/dev/null 2>&1 || {
  echo "找不到 agent-manager 仓库：$AF_REPO（设 AF_REPO 指向本地克隆）" >&2; exit 1; }
git -C "$AF_REPO" cat-file -e "$SHA^{commit}" 2>/dev/null || {
  echo "agent-manager 里没有钉版提交 $SHA（先在 $AF_REPO 执行 git fetch）" >&2; exit 1; }

rm -rf "$DEST"
mkdir -p "$DEST"
git -C "$AF_REPO" archive "$SHA" agent-framework/e2e agent-framework/bench/mock-mcp | tar -x -C "$DEST"
SUITE="$DEST/agent-framework/e2e"
echo "$ROOT" > "$DEST/agent-framework/.dsh-root"   # overlay 的 start-agent.sh 据此找到 dsh 仓库

# 覆盖层漂移校验必须在覆盖之前：上游脚本变了就不该继续叠加旧覆盖层
node "$HERE/verify.mjs" "$AF_REPO" "$SHA" "$DEST" --drift-only

cp "$HERE"/overlay/scripts/* "$SUITE/scripts/"
chmod +x "$SUITE"/scripts/*.sh "$SUITE/scripts/reset-data.mjs"

# 套件依赖（playwright 等）：上游工作区的 lockfile 与钉版一致且已安装则软链复用，否则 npm ci
NODE_MODULES_SRC="${AF_E2E_NODE_MODULES:-$AF_REPO/agent-framework/e2e/node_modules}"
if [ -d "$NODE_MODULES_SRC/@playwright/test" ] \
   && cmp -s "$SUITE/package-lock.json" "$AF_REPO/agent-framework/e2e/package-lock.json"; then
  ln -s "$NODE_MODULES_SRC" "$SUITE/node_modules"
  echo "[sync] 套件依赖：复用 $NODE_MODULES_SRC（lockfile 与钉版一致）"
else
  echo "[sync] 套件依赖：npm ci（$SUITE）"
  (cd "$SUITE" && npm ci --no-audit --no-fund)
fi

node "$HERE/verify.mjs" "$AF_REPO" "$SHA" "$DEST" --integrity-only
echo "[sync] 就绪：$SUITE @ ${SHA:0:8}（dsh 覆盖层已叠加）"
