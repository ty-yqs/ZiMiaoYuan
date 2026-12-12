#!/usr/bin/env bash
#
# 部署识猫相关云函数并做健康检查
#
# 为什么需要这个脚本：云函数分两类，部署方式不同，搞错会「部署成功但运行时崩溃」——
# 实测踩过：getSettings 用了 `--install-dependency false`，而它需要 npm 依赖，
# 结果运行时 `Cannot find module 'wx-server-sdk'`，小程序拿不到任何开关，
# 后台明明打开了「浏览动态 / 拍照识猫」，前端全部不显示，且 tcb 仍显示「部署成功」。
#
# 用法：
#   bash deploy/reid/scripts/deploy-functions.sh          # 部署 + 健康检查
#   bash deploy/reid/scripts/deploy-functions.sh --check  # 只健康检查
#
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
ENV_ID="${TCB_ENV_ID:-cloud2-d1gbjipxm9c21dd8d}"
export PATH="$HOME/.local/bin:$PATH"

# 依赖在仓库里预先打包（lib/ + node_modules 随代码上传），所以不需要云端安装
BUNDLED="reidIdentify reidAdmin"
# 需要云端 npm install 的函数
NEEDS_INSTALL="getSettings manageSettings aiVision getRecords getAllRecords getBanners getStats addCat uploadRecord deleteRecord"

CHECK_ONLY=0
[ "${1:-}" = "--check" ] && CHECK_ONLY=1

deploy_one() {
  local fn="$1" install="$2"
  if [ "$install" = "false" ]; then
    # 打包体积大（ORT），先本地生成函数包
    if [ "$fn" = "reidIdentify" ] || [ "$fn" = "reidAdmin" ]; then
      node "$ROOT/deploy/reid/scripts/build-function.js" "$fn" >/dev/null 2>&1 || true
    fi
  fi
  echo "--- 部署 $fn (install-dependency=$install)"
  timeout 900 tcb fn deploy "$fn" --force --install-dependency "$install" -e "$ENV_ID" 2>&1 \
    | grep -E "部署成功|失败|error" | tail -1
}

if [ "$CHECK_ONLY" -eq 0 ]; then
  for fn in $BUNDLED; do deploy_one "$fn" false; done
  for fn in $NEEDS_INSTALL; do
    # 只部署仓库里存在的函数
    [ -d "$ROOT/cloudfunctions/$fn" ] && deploy_one "$fn" true
  done
fi

# ===== 健康检查：任何「Cannot find module / 运行时错误」都必须暴露出来 =====
echo
echo "================ 健康检查 ================"
FAIL=0
for fn in getSettings reidIdentify reidAdmin getAllRecords getRecords manageSettings; do
  [ -d "$ROOT/cloudfunctions/$fn" ] || continue
  OUT=$(tcb fn invoke "$fn" --params '{"action":"status","page":1,"pageSize":1}' -e "$ENV_ID" 2>&1)
  if echo "$OUT" | grep -q "Cannot find module"; then
    echo "✖ $fn  缺少依赖（Cannot find module）→ 必须用 --install-dependency true 重新部署"
    echo "$OUT" | grep "Cannot find module" | head -1
    FAIL=1
  elif echo "$OUT" | grep -qE "errorCode|errorMessage"; then
    echo "✖ $fn  运行时报错"
    echo "$OUT" | grep -E "errorMessage" | head -1
    FAIL=1
  elif echo "$OUT" | grep -q "调用成功"; then
    echo "✔ $fn"
  else
    echo "? $fn  返回不可识别，请人工查看"
  fi
done

if [ "$FAIL" -ne 0 ]; then
  echo
  echo "存在不健康的云函数，请修复后重跑本脚本。"
  exit 1
fi
echo "全部健康。"
