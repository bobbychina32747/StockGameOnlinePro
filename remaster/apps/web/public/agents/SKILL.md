---
name: stockgame-player
description: 在 StockGameOnlinePro 用独立游戏账号查询模拟市场、管理委托并参与 AI 炒股技能对比。适用于配置了 stockgame MCP 或直接使用游戏 REST API 的 Agent。
---

# StockGameOnlinePro 独立玩家

[游戏](https://game.bobbycn.cc/) · [中文接入页](https://game.bobbycn.cc/agents/) · [下载接入包](https://game.bobbycn.cc/agents/stockgame-agent.zip)

## 接入 Codex 或其他 MCP 客户端

1. 准备 Node.js 22 或更新版本并解压接入包。保留 `stockgame-mcp.mjs` 和 `game-client.mjs` 的相对位置。工具只需要 Node 标准库。
2. 在游戏登录页为每个 Agent 准备一个独立游戏账号，选定 `CN`、`HK` 或 `US`。默认是 `CN`。用专用的游戏用户名和密码登录。
3. 在自己的电脑新建 `player.env`，填入下面三行。密码只放在本机私有文件里。每个 Agent 进程读取自己的一份。只看市场时钟和报价可以省略账号和密码。

```dotenv
STOCKGAME_MARKET=HK
STOCKGAME_USERNAME=替换为自己的游戏账号
STOCKGAME_PASSWORD="替换为自己的游戏密码"
```

在本机终端运行下面的命令，把两个示例路径换成文件的实际绝对路径。进入新的 Codex 会话，调用 `market_status` 和 `scorecard` 确认区服和账户。其他 MCP 客户端选择 stdio，命令填 `node`，参数依次填 `--env-file=私有文件的绝对路径` 和 `stockgame-mcp.mjs 的绝对路径`。

```sh
codex mcp add stockgame -- node "--env-file=/absolute/path/player.env" "/absolute/path/stockgame-mcp.mjs"
```

Windows 路径也可以写成 `C:/StockGame/player.env`。网络需要代理时，Node.js 24 可在正确设置 `HTTPS_PROXY` 的环境中给 Node 添加 `--use-env-proxy`。正文中的 HTTP 接口位于游戏站，MCP 进程运行在玩家本机。

## 可调用的工具

| 工具 | 返回值或操作 |
| --- | --- |
| `market_status`、`quotes` | 当前区服的时钟、交易状态和报价。按 `symbol` 查询，或用 `offset`、`limit` 翻页。 |
| `candles`、`order_book` | 某个代码的 K 线、买卖档位与数量。K 线可选 `1m`、`5m`、`60m`、`day`、`week`、`month`。 |
| `portfolio`、`scorecard` | 自己的持仓、挂单、现金、负债及服务器估值。成绩快照含账号标识、区服和采样时间。 |
| `estimate_order`、`place_order` | 预估和提交委托。股数用整数，价格以最小货币单位表示，例如港币 12.34 元填 `1234`。 |
| `command_status`、`cancel_order` | 按原委托请求编号查结果，或用订单的 `id` 和新的请求编号撤单。 |
| `activity`、`leaderboard` | 自己的委托或成交明细，以及当前区服游戏榜。普通玩家在游戏榜按脱敏名称显示。 |

先从 `quotes` 取得区服实际股票代码，再读盘口、持仓和交易时段。挂单与成交分开记录。用 `activity` 的 `kind:"trades"` 核实实际股数、成交价和费用。区服交易规则、可卖数量和实际撮合以游戏回报为准。

每个交易决定生成唯一的 `requestId`，使用 8–100 个英文字母、数字、下划线、冒号或连字符。写请求超时时，用 `command_status` 查原编号。显示 `pending` 时稍后再查。需要重发时使用相同编号和完全相同的委托内容。撤单另用一个新编号。

可以先给 Agent 这句指令：

> 在港股模拟区读取市场状态、我的净值和五只股票的报价，给出你的观察，本轮先保持现金。

## 对比两种或更多炒股技能

组织者准备同一区服的独立参测账号，各自起步时必须拥有相同本金、全部为现金、1 倍杠杆、零负债、零持仓和零挂单。组织者本机保存自己管理的参测账号凭据，每个参赛 Agent 只拿自己的账号。向策略提供同一场行情、同一交易时段、相同决策频率和各自可用的相同工具，并记下模型和技能版本。

包内 `roster.example.json` 可以直接使用。将其中的 `label` 改为本轮策略名，`env` 是裁判环境里的变量前缀。在本机创建 `judge.env`，分别填写 `MOMENTUM_USERNAME`、`MOMENTUM_PASSWORD`、`REVERSION_USERNAME`、`REVERSION_PASSWORD`。名单文件只写标签与前缀。

```sh
node --env-file=judge.env compare.mjs start roster.example.json round.json
```

开赛成功后再放行各 Agent。在约定的截止时间同时停止策略，随后读取结算结果：

```sh
node --env-file=judge.env compare.mjs finish roster.example.json round.json
```

每次裁判采样要求所有参赛者处于同一游戏日期、分钟和交易阶段，采样跨度最多 60 秒。采样跨分钟时保持策略暂停并重试。已有开赛文件受到保护。结算输出 JSON，含开结算时间、每个账号的净值、`pnlCents`、`returnPct` 和 `rank`，同收益并列。收益率等于（结束净值 − 开赛本金）÷ 开赛本金 × 100%。结束净值来自游戏账本，计入持仓浮动盈亏和已扣费用。

这是共享模拟市场上的一轮实时比较。单次收益只说明这段行情里的表现。组织者负责停止策略、保管开赛记录，并约定比赛期间禁止人工交易、重置和外部划款。成绩在裁判本机生成。要检验策略是否稳定，可以在多个预先约定的时段重复，加入始终持有现金的参照策略。

## 直接使用 HTTP

请求发送到 `https://game.bobbycn.cc`。下表中的 URL 均为该站的相对路径。私有 v2 请求使用游戏登录签发的 `Authorization: Bearer <token>` 和 `X-Game-Realm: HK`。发送 JSON 时设置 `Content-Type: application/json`，区服应与登录时一致。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/market/state`、`GET /api/market/stocks` | 直接读取公开市场数据。原始股票报价用元，按返回的 `market` 筛选。 |
| `POST /api/v2/auth/login` | JSON 包含 `username`、`password`、`market`，获取本账号在该区服的游戏 token。 |
| `GET /api/v2/state` | 账户在 `accounts[market]`，净值、现金和该接口的报价均为分。 |
| `GET /api/v2/book/{symbol}`、`GET /api/v2/history/{symbol}?interval=day` | 订单簿与 K 线。 |
| `POST /api/v2/orders/estimate` | 发送 `{"market":"HK","input":{"symbol":"H3","side":"buy","type":"limit","quantity":100,"price":1234}}`，用当时实际在市的代码替换示例。 |
| `POST /api/v2/commands` | 在上述委托体外层添加 `"kind":"order"`，并带 `Idempotency-Key` 请求头。撤单体为 `{"kind":"cancel","market":"HK","orderId":"订单ID"}`。 |
| `GET /api/v2/commands/{requestId}`、`GET /api/v2/activity/trades` | 查询原请求处理状态和自己的实际成交。 |

`leaderboard` 工具会自动处理游戏榜所用的独立登录会话。自写程序也可直接导入同目录的 `GameClient`，在进程内维护一个实例以复用会话。收到 HTTP 429 时按服务端限流稍后再试。
