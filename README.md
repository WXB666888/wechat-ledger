# 微信 AI 记账机器人（NAS 通用版）

跑在 NAS / Docker 上的微信记账机器人：**在微信里发一句话或一张付款截图，自动记账到 ezBookkeeping**。支持双人记账、多笔消费智能拆分、本地极速识别、每日简报、定时提醒。

```
微信发「晚饭50，打车20」 → 机器人拆成两笔 → 各自分类 → 记两笔账 ✅
```

特性：

- 文字 / 图片（付款截图、小票）自动识别记账
- **本地极速识别**：充电、打车、外卖、奶茶、吃饭、加油等常见消费用内置规则直接分类，**零 AI 调用、秒级返回**；AI 接口挂了也能正常记账
- **自学习纠错**：发「星巴克归到饮料」就能让机器人记住，以后自动按此分类；账本里没有这个分类时机器人会**自动新建**，越用越准
- **微信里建分类/标签**：发「新建分类 摄影器材」「新建标签 孩子」直接写进账本，不用去网页点
- **多笔智能拆分**：一句话里有几笔消费就拆成几笔，各自正确分类（如「晚饭50打车20」），并行识别不等待
- 多人记账：**人数不限**，每人各用自己的微信，自动打上各自标签、各查各的账
- 图片指纹去重：同一张图重复发不会重复记账
- 支持「昨天吃饭30」这类补记、`撤销`、`查账` 等指令
- 每日收支简报 + 定时记账提醒：**发条微信就能改时间**；随时问「今日简报」「本月开销」就回简报，不用改配置、不用重启
- **无 web 端口、无 docker.sock 挂载**：换绑走命令行脚本，不给系统留后门

---

## 一、工作原理与依赖

整套系统由 **2 个容器** 组成（`docker compose` 一次拉起）：

| 容器 | 作用 | 是否必需 |
|---|---|---|
| `ezbookkeeping` | 账本 + AI 识别（官方镜像 `mayswind/ezbookkeeping`）| ✅ 必需 |
| `wechat-ledger` | 微信机器人，收发消息、调用账本 | ✅ 必需 |

**你需要自己准备的东西**（本仓库不含）：

1. 一台装好 Docker 且支持 `docker compose` 的 NAS / 服务器（绿联、群晖、威联通、极空间等均可）
2. **一个 AI 接口的 base_url + API Key + 模型名**——用于把「午饭花了25」这类文字解析成金额和分类。可以是：
   - DeepSeek 官方（`https://api.deepseek.com/v1`，模型 `deepseek-chat`），或
   - 任何 OpenAI 兼容的中转接口 / 自建服务
   - 这个接口要配两处：ezBookkeeping 的识别（图片记账必需）、机器人的多笔拆分（可选但推荐），见第二步。
   - **本地规则兜底**：机器人内置了常见消费的本地识别规则，文字记账不配 AI 也能分类；但**图片记账仍依赖 ezBookkeeping 的 AI**。想完全不用 AI，就只能发文字。

> 微信通道走官方 iLink 协议（机器人主动连微信服务器），**不需要公网 IP、不需要 DMZ、不需要域名**，家里宽带即可运行。

---

## 二、快速部署

### 1. 下载项目

```bash
git clone <你的仓库地址>.git wechat-ledger
cd wechat-ledger
```

或下载 zip 解压后进入目录。

### 2. 一键初始化

```bash
chmod +x scripts/setup.sh
./scripts/setup.sh
```

它会检查 Docker、创建数据目录、生成 `config.json` 和 `.env`。

### 3. 填写配置

**(1) 编辑 `config.json`**（关键）：

```jsonc
{
  "ezbookkeeping": {
    "url": "http://ezbookkeeping:8080",   // 保持不变（compose 内部地址）
    "loginName": "你的账本用户名",          // 见下方"获取账本 ID"
    "password": "你的账本密码",
    "sourceAccountId": "账本默认账户 ID"
  },
  "ai": {                                  // 用于「多笔拆分」，可选但推荐
    "url": "https://api.deepseek.com/v1",  // 可与下方 ezbookkeeping.ini 用同一个接口
    "apiKey": "你的 AI API Key",
    "model": "deepseek-chat"
  },
  "localRecognition": {                    // 本地极速识别，推荐开启
    "enabled": true,                       // 常见消费用内置规则直接分类，零 AI、秒级
    "learnEnabled": true,                  // 允许「XX归到YY」纠错学习
    "rules": { "微信红包": "礼品红包" }     // 自定义关键词->分类名（可选）
  },
  "persons": [
    { "name": "阿鑫", "tagId": "标签ID", "isPrimary": true,  "keywords": ["我", "老公"] },
    { "name": "阿惠", "tagId": "标签ID", "isSecondary": true, "keywords": ["老婆", "媳妇"] }
  ],
  "schedule": {
    "dailyReport": { "enabled": true, "hour": 22, "minute": 30 },
    "reminders": [ { "enabled": true, "hour": 13, "minute": 0 }, { "enabled": true, "hour": 19, "minute": 0 } ]
  }
}
```

- `persons` 决定记账人，**人数不限**：第一个是默认账号，后面每人对应一个微信。名字随便改。
- `tagId` 是账本里的标签 ID，用于标记「这笔是谁花的」。不想区分记账人可留空 `""`。
- **加第 3 个人及更多**：在 `persons` 数组里复制一项，改 `name`（要和账号名一致）、`tagId`（先在账本里建好标签）、`keywords`（可选，文本里提到这些词就记到这个人）。重启后机器人会为新名字弹出扫码二维码，扫完即可用。
- 想减少记账人？从 `persons` 里删掉对应项，重启即可（已绑定的微信号不再监听）。
- `schedule` 是**默认**推送时间；更推荐直接在微信里说一句改（见下方），改完存进 `data/schedule.json`，优先级高于这里的配置。`enabled: false` 可默认关闭简报或提醒。
- `ai` 段是多笔拆分用的。不填也能用（一句话多笔时会按标点本地拆分），但填了拆得最准。**没有 AI 接口的话这段删掉即可。**
- `localRecognition` 是本地极速识别：内置的关键词规则（充电/打车/外卖/奶茶/吃饭/加油/停车/电影等）命中后直接分类，**不调 AI、秒级返回、AI 挂了也能记账**。命中不了才走 AI。`enabled: false` 可关闭（全交给 AI）。`rules` 里可补充你自己的关键词→分类名（分类名要和账本里完全一致）。

**(2) 编辑 `config/ezbookkeeping.ini`**：把 `[llm_text_recognition]` 和 `[llm_image_recognition]` 两段的 3 个 AI 项改成你自己的（共 2 处 × 3 行）：

```ini
openai_compatible_base_url = https://api.deepseek.com/v1
openai_compatible_api_key = sk-你的密钥
openai_compatible_model_id = deepseek-chat
```

用中转服务就填中转的地址/key/模型名。**不配 AI 的话图片识别无法工作**（图片靠 ezBookkeeping AI）；文字记账则由机器人的本地规则兜底，常见消费照样能记（只是分类不如 AI 灵活）。

**(3) （可选）编辑 `.env`**：改端口映射，避免和 NAS 上其他服务冲突。

### 4. 启动

```bash
docker compose up -d --build
```

首次启动会自动构建机器人镜像、拉取 ezBookkeeping 官方镜像。用 `docker compose logs -f` 看日志。

### 5. 扫码绑定微信

启动后看机器人日志：

```bash
docker compose logs -f wechat-ledger
```

会打印：

```
===== 请用「阿鑫」的微信扫码 =====
阿鑫 二维码链接: https://liteapp.weixin.qq.com/q/...
等待「阿鑫」扫码...
```

用对应微信扫码确认即可。两个账号依次绑定。绑定后机器人自动开始监听。

> 后续换绑（换微信、二维码过期）用命令行脚本 `./scripts/rebind.sh`，见下方第五节。

### 6. 验证

给机器人发消息：

```
午饭花了25
```

收到「已记账 ✅ 支出 25.00 元」就成功了。再试一句多笔的：

```
晚饭50，打车20
```

应该收到「已记账 2 笔」并分别列出，分类各归各位。

---

## 三、如何获取账本 ID（sourceAccountId / tagId）

先启动 ezBookkeeping 并网页登录（`http://你的NAS_IP:39967/`），注册管理员账号（这个账号密码就是 `config.json` 里的 `loginName`/`password`）。然后：

**获取账户 ID**（`sourceAccountId`，记账默认账户）：

```bash
TOKEN=$(curl -s -X POST http://你的NAS_IP:39967/api/authorize.json \
  -H 'Content-Type: application/json' \
  -d '{"loginName":"你的账本用户名","password":"你的账本密码"}' | jq -r .result.token)
curl -s http://你的NAS_IP:39967/api/v1/accounts/list.json -H "Authorization: Bearer $TOKEN" | jq .
```

返回里 `id` 就是账户 ID，`name` 是账户名。把要作为默认记账账户的 id 填进 `sourceAccountId`。

**获取标签 ID**（`tagId`，记账人标记）：

先在 ezBookkeeping 网页里创建标签（设置 → 标签），比如「阿鑫」「阿惠」。然后：

```bash
curl -s http://你的NAS_IP:39967/api/v1/transaction/tags/list.json -H "Authorization: Bearer $TOKEN" | jq .
```

把对应名字的标签 `id` 填进 `persons[].tagId`。

> 没有 `jq` 就直接看返回的 JSON 找 `id` 字段。

---

## 四、常用指令（发微信给机器人）

| 指令 | 效果 |
|---|---|
| `中午吃饭花了45` / `打车28元` | 记一笔支出 |
| `晚饭50，打车20` | **多笔拆分**：拆成两笔各自分类 |
| `电瓶车充电两块` / `昨天午饭30` | 支持中文金额、补记 |
| [付款截图] | 识别图片自动记账（重复图会提示） |
| `新建分类 摄影器材` / `新增收入分类 兼职` | 在账本里新建分类（一级） |
| `在食品饮料下建分类 坚果` | 新建二级分类（父分类要先存在） |
| `新建标签 孩子` | 在账本里新建标签（配合多人记账） |
| `星巴克归到饮料` | **纠错学习**：记住这个关键词的分类，分类不存在会自动建 |
| `刚才那笔改成打车` | **纠错学习**：把最近一笔的关键词改成指定分类 |
| `今天花了多少` | 查自己今天的账 |
| `今日简报` / `今日开销` / `今日收支简报` | **随时问今日简报**，直接回给你 |
| `今月简报` / `本月开销` / `本月收支简报` | **随时问本月简报**，直接回给你 |
| `现在发简报` / `给我发简报` | 主动把今日简报推给两个账号 |
| `本月花了多少` / `这周花了多少` | 时间范围汇总（按人） |
| `阿惠花了多少` | 按记账人查（名字按 config 里的配） |
| `撤销` / `删掉最后一笔` | 删除自己最近一笔 |
| `查看推送时间` | 看当前简报/提醒时间 |
| `简报改到23:00` / `晚上十点半发简报` | **改简报时间**，下次到点生效 |
| `提醒改成12:30和18:00` | **改提醒时间**（可多个） |
| `加个提醒8:00` | 追加一个提醒，不影响已有的 |
| `关闭简报` / `取消提醒` | 关掉对应推送；说「开启简报/提醒」恢复 |
| `/help` | 帮助 |

> **改时间是即时生效的**：机器人收到指令会重排定时器并写入 `data/schedule.json`，容器重启也不丢；想回到配置文件里的默认值，删掉 `data/schedule.json` 再重启即可。时间支持 `23:30`、`晚上8点`、`十点半`、`中午12点` 等写法。

> **简报查询是直接回给提问者的**，不会打扰另一个人；内容是整本账（两人合计），含总支出/总收入/分类明细/单笔明细。「今天花了多少」「本月花了多少」仍是只查自己的账。本月简报的单笔明细带日期，今日简报只带时间。

> **速度**：命中本地规则的常见消费（充电/打车/外卖/奶茶/吃饭等）秒级返回、零 AI 调用；本地识别不了才走 AI，多笔时并行识别，笔数多也不会累加等待。纠错学习的结果存在数据目录的 `rules.json`，容器重建不丢。

---

## 五、换绑微信（命令行脚本）

本版本**没有网页后台**——不给系统留无认证的 web 端口和 docker.sock。换绑用脚本：

```bash
./scripts/rebind.sh status    # 查看当前绑定了谁
./scripts/rebind.sh 阿惠      # 只换绑某个账号（自动备份+重启+扫码）
./scripts/rebind.sh all       # 全部账号重新扫码
```

执行后看日志 `docker compose logs -f wechat-ledger`，机器人会打印二维码路径或链接，用对应微信扫码即可。脚本会自动把原 `accounts.json` 备份为 `data/accounts.json.bak_rebind`，误操作可恢复。

> **注意**：换绑后要让对方先发一条消息给机器人，机器人才能拿到推送凭证——否则收不到每日简报和记账提醒。这是微信 iLink 的机制，不是 bug。

---

## 六、常见问题

**Q：发消息没反应 / 提示「没识别出金额」？**
先看 ezBookkeeping 日志：`docker compose logs ezbookkeeping`。如果出现 `failed to request third party api`，是 AI 接口没配好或连不上——检查 `config/ezbookkeeping.ini` 里的 base_url/key/model 是否正确、服务是否可达。如果本地规则命中（充电/打车/吃饭等常见消费），即使 AI 连不上也能正常记账，只有识别不了的才依赖 AI。

**Q：某类消费总被分错类？**
用纠错指令直接教它：发「关键词 归到 分类名」，如「星巴克归到饮料」。以后含这个关键词的消费都会按你指定的分类记录。规则存在 `data/rules.json`，也可直接编辑该文件（关键词→分类名）。**如果账本里还没有这个分类，机器人会自动新建**（默认建在支出一级分类下，图标和颜色沿用现有分类）。

也可以单独建分类/标签：发「新建分类 摄影器材」「新增收入分类 兼职」「在食品饮料下建分类 坚果」「新建标签 孩子」。已存在的不会重复建；二级分类的父分类要先存在。

**Q：本地识别和 AI 冲突时听谁的？**
本地规则命中就用本地（本地对中文金额「两块」和补记时间「昨天」解析更准）；含实物商品信号（如「咖啡机」「充电宝」）的文本会主动跳过本地规则、交给 AI 判别，避免望文生义误分类。

**Q：一句话两笔消费被合并成一笔了？**
确认 `config.json` 里填了 `ai` 段。没填时会降级为按标点本地拆分，遇到不用标点分隔的句子（如「晚饭50打车20」）就拆不开，会合并记账。填了 AI 就能正确拆开。

**Q：账户/标签 ID 填错了？**
机器人会用这些 ID 写入账本。填错会导致记账失败或打错标签，按上面「获取账本 ID」重新查。

**Q：端口冲突？**
改 `.env` 里的 `EBK_PORT`。

**Q：数据会丢吗？**
不会。账本数据在 `ezbookkeeping/data`、机器人绑定状态在 `data/`，都已挂载持久化。升级时 `docker compose pull && up -d` 即可。

**Q：必须用公网/DMZ 吗？**
不需要。整套系统只出站连微信和 AI 接口。机器人和账本之间走 compose 内部网络，别改成公网域名。

**Q：为什么没有换绑网页后台？**
网页后台需要挂载 docker.sock（容器可操控宿主机 Docker）且通常无认证，是很大的安全隐患。本版本改用命令行脚本换绑，更安全。换绑不是日常操作，敲一行命令完全够用。

---

## 七、目录结构

```
wechat-ledger/
├── docker-compose.yml          # 一键编排（2个服务）
├── Dockerfile                  # 机器人镜像
├── .dockerignore
├── .env.example                # 端口配置样例
├── config.json.example         # 机器人配置样例 ← 主要改这个
├── config/
│   └── ezbookkeeping.ini       # 账本配置 ← 填 AI 接口
├── data/                       # 机器人运行时数据（自动生成）
│   ├── accounts.json           # 微信绑定账号
│   ├── contacts.json           # 推送凭证
│   ├── rules.json              # 自学习规则（纠错指令写入，可编辑）
│   ├── schedule.json           # 微信对话设置的推送时间（删掉可恢复默认值）
│   └── ...
├── ezbookkeeping/              # 账本数据（自动生成）
│   ├── data/
│   └── storage/
├── src/
│   └── bot.js                  # 机器人源码（多笔拆分 + 本地识别 + 自学习）
├── scripts/
│   ├── setup.sh                # 初始化脚本
│   └── rebind.sh               # 换绑脚本
└── README.md
```

---

## 八、安全提示

- `config.json` 和 `config/ezbookkeeping.ini` 含账号密码和 API Key，**不要提交到公开仓库**。本仓库只提供 `.example` 和脱敏 ini。
- 本版本**不暴露任何管理端口、不挂载 docker.sock**，机器人只出站连接微信和 AI，不给内网留后门。
- 换绑、重启等操作都需要 SSH 登录 NAS 执行，天然受 SSH 密钥保护。
- 建议定期备份 `data/` 和 `ezbookkeeping/data/`。
