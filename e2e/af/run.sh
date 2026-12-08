#!/usr/bin/env bash
# 上游 e2e 分组对 dsh 运行时的一键门禁：env-up → playwright → 总是 env-down → 刷新验收矩阵。
# 与上游 scripts/run.sh 同序（check-fixtures → env-up → playwright → env-down → 退出码透传），
# 另产出 Playwright JSON 报告供 report.mjs 汇总成 e2e/af/PARITY.md。
#
# 用法：bash e2e/af/run.sh <分组|project> [playwright 透传参数...]
#   bash e2e/af/run.sh core                       # e2e-core 全组（api-core + api-models + api-reload + ui）
#   bash e2e/af/run.sh api-core --grep "S1|S2"    # 聚焦若干用例（带透传参数时报告按焦点运行合并进矩阵）
set -uo pipefail
source "$(cd "$(dirname "$0")" && pwd)/lib.sh"

GROUP="${1:?用法：run.sh <分组|project> [playwright 透传参数...]}"
shift
PROJECTS="$(af::projects "$GROUP")" || exit 2
af::suite
af::require_dsh
af::env
# env-up 的实例拓扑按分组选择；按 project 名聚焦时沿用 core 拓扑（单实例）
case "$GROUP" in
  core|multi|sandbox|lifecycle|lifecycle-reuse|agui|protocol|protocol-multi|router) export E2E_GROUP="$GROUP" ;;
  *) export E2E_GROUP="${E2E_GROUP:-core}" ;;
esac

REPORT="$AF_REPORT_DIR/$GROUP.json"
[ "$#" -gt 0 ] && REPORT="$AF_REPORT_DIR/$GROUP.focus-$(date +%s).json"
rm -f "$AF_REPORT_DIR/$GROUP.json"

node "$AF_SUITE/scripts/check-fixtures.mjs" || { echo "[run] 录制件校验失败"; exit 1; }
cd "$AF_SUITE"
FAILED=0
bash scripts/env-up.sh || FAILED=1
if [ "$FAILED" -eq 0 ]; then
  # shellcheck disable=SC2086  # PROJECTS 是有意拆分的多个 --project 参数
  # spec 里直连数据库的用例指向 dsh 自己的库（与 test.sh 同口径）
  MYSQL_URL="$(af::dsh_jdbc)" PLAYWRIGHT_JSON_OUTPUT_NAME="$REPORT" npx playwright test $PROJECTS --reporter=line,json "$@" || FAILED=1
fi
bash scripts/env-down.sh
node "$AF_HERE/report.mjs" || true
exit "$FAILED"
