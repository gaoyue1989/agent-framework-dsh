#!/usr/bin/env bash
# 从钉版基线源码构建 Java 版 AF jar——差分对照（golden.mjs）的金标准来源。
#
# 为什么不用本机现成的 jar：工作区 target/ 里的 jar 构建身份未知（多半是某个 release tag），与
# e2e/af/AF_BASELINE 差着几十上百个提交，拿它录出的金标准口径不对。这里把钉版提交经 git archive
# 导出到独立目录再构建，jar 的身份因此精确等于基线；全程不检出、不改动 agent-manager 工作区。
# 导出目录里连同上游 e2e 的原始编排脚本一起保留，golden.mjs capture 直接复用它们拉起实例
# （与上游 CI 同一条路径：同一套 mock、配置渲染、数据重置、启动 env）。
#
# 用法：bash e2e/af/build-af.sh [--force]
#   产物：${AF_BUILD_ROOT:-/tmp}/af-<基线短 SHA>/agent-framework/target/agent-framework-*.jar
#         （已存在则直接跳过，--force 重建）
#   依赖：JDK 21、Maven。先离线（-o）构建，失败再联网重试；AF_BUILD_OFFLINE=1 强制只离线。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib.sh
source "$HERE/lib.sh"

FORCE="${1:-}"
SHA="$(cat "$HERE/AF_BASELINE")"
REPO="$(af::repo)"
DEST="$(af::build_dir)"

git -C "$REPO" cat-file -e "$SHA^{commit}" 2>/dev/null || {
  echo "agent-manager 里没有钉版提交 $SHA（先在 $REPO 执行 git fetch）" >&2; exit 1; }
# rm -rf 的护栏：目录名由基线 SHA 推出，且 AF_BUILD_ROOT 不能把 DEST 顶到根上
case "$DEST" in
  "/af-${SHA:0:8}") echo "AF_BUILD_ROOT 不能是根目录：$DEST" >&2; exit 2 ;;
  */"af-${SHA:0:8}") ;;
  *) echo "构建目录不合法：$DEST" >&2; exit 2 ;;
esac

if [ "$FORCE" != "--force" ] && compgen -G "$DEST/agent-framework/target/agent-framework-*.jar" > /dev/null; then
  echo "[build-af] 已存在，跳过构建（--force 重建）："
  ls -1 "$DEST"/agent-framework/target/agent-framework-*.jar
  exit 0
fi

rm -rf "$DEST"
mkdir -p "$DEST"
git -C "$REPO" archive "$SHA" agent-framework | tar -x -C "$DEST"
echo "[build-af] 已导出 agent-framework @ ${SHA:0:8} → $DEST"

cd "$DEST/agent-framework"
if ! mvn -o -q -DskipTests package; then
  [ "${AF_BUILD_OFFLINE:-0}" = "1" ] && { echo "[build-af] 离线构建失败（AF_BUILD_OFFLINE=1 不联网重试）" >&2; exit 1; }
  echo "[build-af] 离线构建失败，改为联网重试"
  mvn -q -DskipTests package
fi
echo "[build-af] 构建完成："
ls -1 "$DEST"/agent-framework/target/agent-framework-*.jar
