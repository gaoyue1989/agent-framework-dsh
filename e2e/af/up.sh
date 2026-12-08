#!/usr/bin/env bash
# 两段式运行（上游「本地两段式」同款）：先 up.sh 拉起环境，再用 test.sh 反复聚焦跑，最后 down.sh。
# 适合迭代调试单个用例——环境只起一次，playwright 参数随便换。
#
#   bash e2e/af/up.sh core                 # 拉起 mock + dsh 实例（分组拓扑同 run.sh）
#   bash e2e/af/test.sh --project=api-core --grep "S1|SEC1"
#   bash e2e/af/down.sh                     # 收尾并刷新验收矩阵
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/lib.sh"
case "$(basename "$0")" in
  up.sh)
    GROUP="${1:-core}"
    af::suite; af::require_dsh; af::env
    case "$GROUP" in
      core|multi|sandbox|lifecycle|lifecycle-reuse|agui|protocol|protocol-multi|router) export E2E_GROUP="$GROUP" ;;
      *) export E2E_GROUP="${E2E_GROUP:-core}" ;;
    esac
    node "$AF_SUITE/scripts/check-fixtures.mjs" && bash "$AF_SUITE/scripts/env-up.sh"
    ;;
  test.sh)
    af::env
    cd "$AF_SUITE" || exit 1
    # shellcheck disable=SC2086  # 调用方传入的参数原样透传
    # spec 里直连数据库的用例（archive-seed 种子、落库断言）指向 dsh 自己的库：表同名同构的断言真跑，
    # 依赖 AF 专有表（agent_state / flyway_schema_history …）的用例按 not-applicable.json 单列
    E2E_BASE="${E2E_BASE:-http://127.0.0.1:${E2E_BASE_PORT}}" \
    MYSQL_URL="$(af::dsh_jdbc)" \
    PLAYWRIGHT_JSON_OUTPUT_NAME="$AF_REPORT_DIR/focus-$(date +%s).json" \
    npx playwright test --reporter=line,json "$@"
    ;;
  down.sh)
    [ -d "$AF_SUITE" ] && bash "$AF_SUITE/scripts/env-down.sh"
    node "$HERE/report.mjs" || true
    ;;
  *) echo "用法：通过 up.sh / test.sh / down.sh 调用" >&2; exit 2 ;;
esac
