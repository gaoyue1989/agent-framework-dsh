# OAF 平行运行时（agent-framework-dsh）——基于 dsh 插件体系，M0 探针
#
# 常用目标：make install / make dump-config / make run / make test / make smoke

SHELL := /bin/bash
DSH_HOME_DIR ?= .dsh-home

export DSH_HOME = $(CURDIR)/$(DSH_HOME_DIR)

.PHONY: install dump-config run test test-ask-deny smoke clean

install:
	pnpm install
	mkdir -p $(DSH_HOME_DIR)
	rm -rf $(DSH_HOME_DIR)/profiles
	ln -s $(CURDIR)/profiles $(DSH_HOME_DIR)/profiles

# 打印合成后的插件树（组合验证，不启动）
dump-config:
	./node_modules/.bin/dsh --profile oaf-web --dump-config

# 本地启动（需 LLM_* / CHECKPOINT_* 环境变量，见 scripts/boot.mjs 头注）
run:
	node scripts/boot.mjs

test:
	node --test "test/*.test.mjs" "test/contract/*.test.mjs"

# 冒烟 e2e：自起 mock LLM（复用 agent-framework 录制回放件）+ 运行时 + 35 项断言
# 前置：本机 MySQL（默认 docker e2e-mysql:13306）+ Redis（默认 docker e2e-redis:16379；AGENT_REDIS_URL 可覆盖）
smoke:
	node e2e/smoke.mjs

# ask 工具挂起与拒绝确定性验证（假 MCP server + 自制回放夹具；前置同上）
test-ask-deny:
	node e2e/ask-deny.test.mjs

# ---- AF e2e 验收覆盖层（上游套件原样对 dsh 实跑；矩阵见 e2e/af/PARITY.md）----
# 本地基础设施：MySQL :13306 / Redis :16379（上游 agent-framework/e2e/scripts/local-infra.sh 同款容器）
AF_E2E_GROUP ?= core
.PHONY: af-sync af-run af-report af-gate af-build af-golden
af-sync:
	bash e2e/af/sync.sh

# 一键门禁：env-up → playwright → env-down → 刷新验收矩阵（AF_E2E_GROUP=core|multi|sandbox|...）
af-run:
	bash e2e/af/run.sh $(AF_E2E_GROUP)

af-report:
	node e2e/af/report.mjs

# 钉版 AF jar（差分对照的金标准来源；需 JDK 21 + Maven，缺省落在 /tmp/af-<基线短 SHA>）
af-build:
	bash e2e/af/build-af.sh

# 差分对照：金标准（e2e/af/golden/af/，对钉版 AF 录制）对比 dsh，tracked 请求全等才通过
# （tracked = corpus.json 里已纳入门禁的请求，随阶段递增；--all 看全量报告）
af-golden:
	node e2e/af/golden.mjs compare --strict

# 棘轮门禁：已通过的上游用例不得回退（对照 HEAD 提交的矩阵）
af-gate:
	node e2e/af/gate.mjs

clean:
	rm -rf $(DSH_HOME_DIR)/logs $(DSH_HOME_DIR)/storage
