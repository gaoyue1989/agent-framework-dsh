#!/usr/bin/env bash
# e2e/af 各入口的公共函数（被 run.sh / up.sh / test.sh / down.sh source；不单独执行）。
#
# 环境变量缺省值对齐上游 scripts/local-infra.sh 的本地基础设施端口；显式注入的 env 优先，
# CI 用 service 容器时由 workflow 注入 3306/6379。分组 → playwright projects 的映射与上游
# scripts/run.sh 同源（新增分组时两处同步）。

AF_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AF_ROOT="$(cd "$AF_HERE/../.." && pwd)"
AF_DEST="$AF_ROOT/.af-e2e"
AF_SUITE="$AF_DEST/agent-framework/e2e"
AF_REPORT_DIR="$AF_HERE/.report"

af::repo() { # agent-manager 本地克隆：显式 AF_REPO > 逐级向上的同层克隆 ../agent-manager（git worktree 嵌在别处时向上也能找到）
  if [ -n "${AF_REPO:-}" ]; then echo "$AF_REPO"; return; fi
  local d="$AF_ROOT" up
  while [ "$d" != "/" ]; do
    up="$(dirname "$d")"
    if [ -e "$up/agent-manager/.git" ]; then echo "$up/agent-manager"; return; fi
    d="$up"
  done
  echo "$AF_ROOT/../agent-manager"
}

af::build_dir() { # 钉版 AF 的源码导出 + jar 构建目录（build-af.sh 产物，golden.mjs 的金标准来源）
  echo "${AF_BUILD_ROOT:-/tmp}/af-$(cut -c1-8 "$AF_HERE/AF_BASELINE")"
}

af::suite() { # 确保物化套件存在（首次自动导出）
  [ -f "$AF_SUITE/tests/api-core.spec.ts" ] || bash "$AF_HERE/sync.sh"
}

af::require_dsh() { # dsh 运行时依赖已安装（profile 的 out-of-tree 插件从仓库 node_modules 解析）
  [ -f "$AF_ROOT/node_modules/@deepseek-ai/dsh/lib/bin.js" ] || {
    echo "dsh 运行时未安装：先在 $AF_ROOT 执行 make install" >&2; exit 1; }
  [ -d "$AF_ROOT/.dsh-home/profiles" ] || {
    echo "dsh profile 未就绪：先在 $AF_ROOT 执行 make install" >&2; exit 1; }
}

af::env() { # 导出上游 env-up.sh / spec 所需的连接信息（已设置的变量不覆盖）
  : "${MYSQL_URL:=jdbc:mysql://127.0.0.1:13306/agent_framework_e2e}"; export MYSQL_URL
  : "${MYSQL_USER:=e2e}"; export MYSQL_USER
  : "${MYSQL_PASS:=e2e-pass}"; export MYSQL_PASS
  # dsh 独占库名（连接沿用 MYSQL_URL；Java 与 dsh 不可共库）
  : "${DSH_DB_NAME:=agent_framework_dsh}"; export DSH_DB_NAME
  : "${REDIS_URL:=redis://127.0.0.1:16379}"; export REDIS_URL
  : "${E2E_BASE_PORT:=8100}"; export E2E_BASE_PORT
  : "${DSH_ROOT:=$AF_ROOT}"; export DSH_ROOT
  mkdir -p "$AF_REPORT_DIR"
}

af::dsh_jdbc() { # 把 MYSQL_URL 的库名换成 dsh 独占库（与 overlay 的 start-agent.sh 同一条 sed）
  printf '%s' "${MYSQL_URL}" | sed -E "s#^(jdbc:mysql://[^/]+)/[^?]*(\?.*)?\$#\1/${DSH_DB_NAME}\2#"
}

af::projects() { # 分组 → projects 参数（与上游 scripts/run.sh 的 case 同源）
  case "$1" in
    core)             echo "--project=api-core --project=api-models --project=api-reload --project=ui" ;;
    reload)           echo "--project=api-reload" ;;
    multi)            echo "--project=api-multi --project=ui-multi --project=api-multi-kill --project=api-sandbox-lifecycle-multi" ;;
    sandbox)          echo "--project=api-sandbox" ;;
    lifecycle)        echo "--project=api-sandbox-lifecycle" ;;
    lifecycle-reuse)  echo "--project=api-sandbox-lifecycle-reuse" ;;
    agui)             echo "--project=api-agui" ;;
    protocol)         echo "--project=api-protocol" ;;
    protocol-multi)   echo "--project=api-protocol-multi" ;;
    router)           echo "--project=api-router" ;;
    api-core|api-models|api-reload|ui|api-agui|api-multi|ui-multi|api-multi-kill|api-sandbox \
    |api-sandbox-lifecycle|api-sandbox-lifecycle-reuse|api-sandbox-lifecycle-multi|api-protocol|api-protocol-multi|api-router)
                      echo "--project=$1" ;;
    *) echo "未知分组或 project：$1" >&2; return 1 ;;
  esac
}
