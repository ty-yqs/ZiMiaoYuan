#!/usr/bin/env bash
#
# miniprogram-preview.sh — 用微信开发者工具 CLI 编译小程序并生成真机预览二维码
#
# 前置条件（一次性）：
#   1. 微信开发者工具已登录（IDE 里打开过项目）
#   2. 已开启 CLI/服务端口：IDE → 设置 → 安全设置 → 服务端口 打开
#      （或第一次跑 `cli islogin` 时按提示输入 y，然后重启 IDE）
#
# 用法：
#   bash deploy/reid/scripts/miniprogram-preview.sh
#   bash deploy/reid/scripts/miniprogram-preview.sh --upload 1.0.0 "拍照识猫"
#
# 产物：
#   ~/reid-preview.jpg   真机预览二维码（用微信扫；默认约 25 分钟有效，
#                        过期就重跑本脚本重新生成）
#
set -uo pipefail

CLI="/Applications/wechatwebdevtools.app/Contents/MacOS/cli"
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
QR="$HOME/reid-preview.jpg"
INFO="$HOME/reid-info.json"

if [ ! -x "$CLI" ]; then
  echo "找不到微信开发者工具 CLI: $CLI" >&2
  echo "macOS 默认安装在 /Applications/wechatwebdevtools.app" >&2
  exit 2
fi

echo "▶ 0/3 检查 CLI 登录状态"
if ! "$CLI" islogin 2>&1 | grep -q '"login":true'; then
  echo "  ✖ CLI 未登录。请打开微信开发者工具登录一次，并确认「设置 → 安全设置 → 服务端口」已开启。" >&2
  echo "    提示：终端里执行 \"$CLI\" islogin，按提示输入 y 后重启 IDE。" >&2
  exit 3
fi
echo "  ✓ 已登录"

echo "▶ 1/3 构建小程序 npm（Vant 组件）"
"$CLI" build-npm --project "$ROOT" 2>&1 | grep -E "cost|warnings|✔|✖" | head -5
echo "  ✓ build-npm 完成"

if [ "${1:-}" = "--upload" ]; then
  VERSION="${2:-}"
  DESC="${3:-}"
  if [ -z "$VERSION" ]; then
    echo "用法: $0 --upload <版本号> <描述>" >&2
    exit 2
  fi
  echo "▶ 2/3 上传体验版 $VERSION"
  "$CLI" upload --project "$ROOT" -v "$VERSION" -d "$DESC" 2>&1 | tail -10
  echo "  ✓ 上传完成（微信公众平台 → 版本管理 → 设为体验版）"
  exit 0
fi

echo "▶ 2/3 编译并生成预览二维码"
rm -f "$QR" "$INFO"
"$CLI" preview --project "$ROOT" --qr-format image --qr-output "$QR" --info-output "$INFO" 2>&1 \
  | grep -vE "^\s*$" | tail -14

if [ -f "$QR" ]; then
  echo ""
  echo "✔ 预览二维码: $QR"
  echo "  用微信「扫一扫」打开；扫码后进入的是预览版，右上角可打开调试。"
  echo "  包体积信息见: $INFO"
else
  echo ""
  echo "✖ 没有生成二维码，请检查上面 CLI 输出（常见原因：服务端口未开、输出路径不可写）。" >&2
  exit 1
fi
