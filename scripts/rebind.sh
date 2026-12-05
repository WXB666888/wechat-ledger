#!/bin/bash
# 微信记账机器人 - 换绑脚本（替代网页后台，无端口暴露、无认证风险）
# 在项目根目录运行：
#   ./scripts/rebind.sh status   # 查看当前绑定状态
#   ./scripts/rebind.sh 阿惠     # 只换绑「阿惠」这个账号
#   ./scripts/rebind.sh all      # 清空所有账号，全部重新扫码
set -e
cd "$(dirname "$0")/.."

case "${1}" in
  status)
    echo "=== 当前绑定状态 ==="
    if [ -f data/accounts.json ]; then
      node -e "const a=require('./data/accounts.json'); a.forEach(x=>console.log(' -',x.name, '已绑定'))"
    else
      echo "(无 accounts.json，未绑定任何账号)"
    fi
    ;;
  all)
    echo ">>> 清空所有账号..."
    [ -f data/accounts.json ] && cp data/accounts.json data/accounts.json.bak_rebind && echo "已备份为 data/accounts.json.bak_rebind"
    echo "[]" > data/accounts.json
    echo ">>> 重启机器人..."
    docker compose restart wechat-ledger >/dev/null
    echo ">>> 已重启。执行：docker compose logs -f wechat-ledger"
    echo ">>> 机器人会打印二维码路径/链接，用对应微信扫码即可"
    ;;
  *)
    NAME="${1}"
    if [ -z "$NAME" ]; then echo "用法: $0 <账号名|all|status>，例如 $0 阿惠"; exit 1; fi
    echo ">>> 换绑账号：$NAME"
    [ ! -f data/accounts.json ] && echo '[]' > data/accounts.json
    cp data/accounts.json data/accounts.json.bak_rebind
    node -e "
      const fs=require('fs');
      const p='./data/accounts.json';
      let a=JSON.parse(fs.readFileSync(p,'utf-8'));
      const before=a.length;
      a=a.filter(x=>x.name!==process.argv[1]);
      fs.writeFileSync(p,JSON.stringify(a,null,2));
      console.log('已移除',before-a.length,'个「'+process.argv[1]+'」账号');
    " "$NAME"
    echo ">>> 重启机器人..."
    docker compose restart wechat-ledger >/dev/null
    echo ">>> 已重启。执行：docker compose logs -f wechat-ledger"
    echo ">>> 机器人会为「$NAME」打印二维码，用微信扫码即可"
    echo ">>> 提醒：换绑后要让对方先发一条消息，否则收不到简报/提醒"
    ;;
esac
