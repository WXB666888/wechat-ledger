#!/bin/bash
# 微信记账机器人 - 一键初始化
# 作用：检查 Docker、创建必要目录和配置文件、拉取/构建镜像
set -e

cd "$(dirname "$0")/.."
echo "============================================"
echo "  微信 AI 记账机器人 · 初始化"
echo "============================================"

# 1. 检查 docker
if ! command -v docker >/dev/null 2>&1; then
  echo "❌ 未找到 docker，请先安装 Docker。"
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "❌ Docker 守护进程不可用，请确认 Docker 已启动，且当前用户在 docker 组。"
  exit 1
fi
echo "✅ Docker 就绪"

# 2. 创建持久化目录
mkdir -p data ezbookkeeping/data ezbookkeeping/storage
echo "✅ 数据目录已创建"

# 3. 配置文件
if [ ! -f config.json ]; then
  cp config.json.example config.json
  echo "✅ 已生成 config.json（请先按说明填写）"
else
  echo "ℹ️  config.json 已存在，跳过"
fi

if [ ! -f .env ]; then
  cp .env.example .env
  echo "✅ 已生成 .env"
else
  echo "ℹ️  .env 已存在，跳过"
fi

echo ""
echo "============================================"
echo "  下一步："
echo "  1) 编辑 config.json 填写账本账号、记账人等"
echo "  2) 编辑 config/ezbookkeeping.ini 填 AI 接口(2处×3行)"
echo "  3) 编辑 config.json 的 ai 段（可选，用于多笔消费拆分）"
echo "  4) docker compose up -d --build"
echo "  换绑微信用 scripts/rebind.sh（无需网页后台）"
echo "  详见 README.md"
echo "============================================"
