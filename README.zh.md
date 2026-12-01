[English](README.md) | **中文**

> 核验：2026-10-29。已验证后端、Go API、两个前端和合成账号浏览器流程；线上仅做只读健康检查，未操作真实玩家。三套锁文件的严重/高危受影响包均为零，中危/低危仍有遗留。详见[安全检查与验证记录](docs/SECURITY-AUDIT-20261029.md)。

# StockGame Online Pro

多人在线模拟炒股游戏，提供持久化账号、三个市场区服、AI 对手和以图表为中心的交易工作台。

**[在线游玩](https://game.bobbycn.cc/)** · [更新日志](CHANGELOG.md) · [许可证](LICENSE)

[![Release](https://img.shields.io/github/v/release/bobbychina32747/StockGameOnlinePro?label=Release)](https://github.com/bobbychina32747/StockGameOnlinePro/releases)
[![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue)](LICENSE)

> **公测版本。** 公司、行情和资金均为模拟数据，订单不会进入真实交易所。

## 可以玩什么

- 交易 **414 支基础虚构股票**：中国、香港和美国三个区服，每区 **23 个行业，每行业六支股票**。IPO 可以扩充股票池。
- 查看一分钟、五分钟、小时、日、周、月蜡烛，使用 MA、BOLL、RSI 指标、复权、缩放和历史回放。
- 提交市价、限价、止损、止损限价、FOK、IOC 和冰山订单，查看部分成交、持仓、挂单和成交记录。
- 研究财报、预期差、分红、宏观发布、行业周期、新闻和订单流。
- 使用基金和融资，在允许的区服做空股票。
- 参加赛季、比较 AI 对手、复盘绩效，并回测均线交叉、RSI 反转和动量策略。
- 在「资产账本」做工，每个区服角色按当地日期每天可上一班。开工 15 分钟后可领 200 单位本区货币，工资与交易盈亏单独核算。已报名赛季时暂停开工和领薪。
- 在「策略研究」给同区玩家私下发送个股观点，可选看涨、看跌或观望。「市场事件」会跟进虚构公司的传闻，后续公告可证实或澄清先前的消息。
- 运行可重放的微观结构实验：在有限流动性、延迟信息和库存做市环境下，对照一次性下单、TWAP、预期量曲线 VWAP 与无目标订单基线。
- 在电脑或手机上使用工作台，切换英文、简体中文、繁体中文以及深浅主题。

统一工作台以原后端作为唯一正式账本和撮合引擎，不另建一套正式资产。

## 账号与市场规则

已在主站登录的玩家打开游戏就能选择区服。首次进入时，有旧游戏账号的玩家可先点「绑定已有游戏账号」，验证原账号密码后继续使用原来的资金、持仓和交易记录。也可以直接使用游戏账密登录。每个账号每区最多一个角色，角色和资产留在原区服。

| 区服 | 基础股票 | 卖出规则 | 做空 | 日涨跌停 | 每个模拟交易日的分钟数 |
| --- | ---: | --- | --- | --- | ---: |
| 中国（`CN`） | 138 | T+1：当日买入，下一游戏日可卖 | 不支持 | 普通股票 ±10%，IPO 可有特殊规则 | 240 |
| 香港（`HK`） | 138 | T+0 | 支持 | 无日涨跌停区间 | 330 |
| 美国（`US`） | 138 | T+0 | 支持 | 无日涨跌停区间 | 390 |

新角色获得 **100,000 单位区服模拟货币**。佣金、税费、借款成本、保证金和强平由后端按游戏规则计算，不代表现实券商或交易所的现行要求。

线上按现实交易日期和时段运行：中国区北京时间 09:30–11:30 / 13:00–15:00，香港区香港时间 09:30–12:00 / 13:00–16:00，美国区纽约时间 09:30–16:00。周末、已配置的交易所节假日、2026 年半日交易及美股夏令时生效。新 K 线使用真实时间戳，已有模拟历史保留；内部交易日计数仍用于结算。连续或加速回放需要显式开启开发模式。

勾选“记住我”后，所选区服的登录最长保留 **7 天**。角色会话使用 HttpOnly Cookie；仅 `REMASTER_COOKIE_SECURE=true` 时附加 Secure 属性，本地 HTTP 与线上 HTTPS 配置不同。“记住我”机制不保存密码；适配服务重启后可以恢复，退出登录立即撤销该会话。站点账号仍要求上游站点会话有效。

## 行情模拟

工作台并行检查配置与登录。实时数据加载期间可以先显示缓存的公开报价和 K 线；账户余额、订单和交易权限仍由新收到的已认证快照决定。切换图表会取消不再需要的请求，内存缓存设有上限，离开交易页后停止历史轮询。[慢网验证记录](docs/QUOTE-SYNC-VALIDATION-20261029.json)列出了模拟条件和实测结果；这些是受控测试耗时，不是线上延迟保证。

股价结合行业校准随机收益、条件波动率、厚尾冲击、隔夜缺口、有界估值漂移、宏观因素、新闻和成交冲击。中国区服对最终报价执行涨跌停限制。成交量随绝对价格变化、持续活跃度、行业参数和各市场盘中形态变化。

近期五分钟线由一分钟数据聚合。新闻和成交同步更新价格、成交量、成交额和蜡烛状态。受价格边界约束的盘中极值产生模拟影线。市场及 AI 快照保存时钟、现金、持仓、成本和活跃度，后端重启时恢复。

AI 对手使用本地规则策略和决策树桩集成，受现金、持仓、敞口、冷却和回撤约束。显示收益由模拟资产和实际撮合计算，不保证盈利。研究回测是独立模拟，不改变玩家账户收益。

### 正式撮合与订单流观测

连续交易订单消耗**共享的有限深度**。玩家挂单、虚拟报价和合成档位按价格与队列顺序竞争；已消耗的合成数量在报价刷新前不能重复使用，也不再以固定滑点制造缺失的股份。市价/IOC 未成交部分撤销，限价余量继续等待，FOK 深度不足时不改变盘口或 AI 余额。

下单面板预估可成交数量、均价、费用和相对最优可成交价的逐档冲击。预估与成交使用同一个计算器，预估不会预占流动性。真实账户的连续交易提交将双边账本和订单记录放入数据库事务，成功后才发布虚拟对手方更新；失败恢复原盘口和冰山队列。现金按精确到分的成交额结算，不用四位小数的显示均价反算。

研究面板区分**静态队列失衡 QI**与有界窗口中的**最优报价事件 OFI**，观测挂单、撤单、报价替换和已提交成交。合成报价刷新同样计入，不能将它解释成知情交易量。正式行情仍是外生市场因素与订单簿成交价结合的混合模型；历史 OHLCV 回测保留近似成本模型，不声称重放真实盘口。详见[成交契约、指标与限制](docs/PRODUCTION-MICROSTRUCTURE.md)和[验证记录](docs/PRODUCTION-MICROSTRUCTURE-VALIDATION-20261103.json)。

### 市场对照实验

打开 **策略研究 → 市场微观结构实验室**，选择种子、目标数量和方向，在相同外部随机信号下运行四组策略。可以调整报价深度、补单间隔、公开信息延迟、知情账户数量、库存风险和合成新闻冲击。图表展示价格路径、价差、深度、事件 OFI、成交量、配对冲击及各角色成交后的价格变动；执行报告同时显示成交率、费用和未成交部分的机会成本。

实验使用浏览器工作线程中的独立合成账户。它是单标的、连续交易、T+0、只做多市场，采用整数分账本、现金与股份预占、价格时间优先和自成交保护，**没有无限流动性兜底**。实验不会提交正式订单或改变玩家余额。可以导出带版本的 JSON 事件日志，导入后机械重放账本并核验 SHA-256。校验值证明内容一致，不证明文件作者身份。

实验室用于机制教学，**并未替换线上行情生成器，也不是经真实 Level 2 校准的模拟器**。潜在价值仍是外生信号，成交价只来自订单簿撮合；做市采用库存启发式，没有求解最优控制；VWAP 使用事先设定的预期量曲线。单个种子的结果不能证明现实金融规律。详见[模型、指标定义与重放约定](docs/MICROSTRUCTURE-LAB.md)。

### 数据与验证

校准研究包含 **350,111 条日线**、**173,865 条五分钟线**、**95,314 条中国市场成交额/换手率记录**及 **24,546 条宏观观测**。生产只加载汇总参数，原始采集数据和玩家数据库不进入仓库。

- 成交量盘中形态留出检验中，**69 支参考股票有 68 支改善**，误差中位数降低约 **57%**。这项检验衡量成交量形态，不衡量交易盈利。
- 盘中条件方差拟合在 **69 个行业/市场组合中有 65 个**优于恒定方差留出基线。
- 独立量价机制对照**没有提升成交量与绝对收益的整体相关**。报告保留了这一限制。

详见 [量价研究](docs/MARKET-MICROSTRUCTURE-20261012.md)、[真实性核对](docs/REALISM-AUDIT-20261013.md)和[完整市场回归](docs/REALISM-MARKET-REGRESSION-20261013.json)。

历史 Level 2 深度、经过校准的价位记忆和行业跳跃事件频率仍有缺口。影线是模拟报价范围，不是复原真实分钟成交路径。本项目是市场模拟，不是经过验证的真实市场副本或预测系统。

交易日历使用带官方来源与核验程度的数据快照，并提供更新校验；现实交易日期缺少覆盖时明确闭市。参见[日历维护与核验程度](docs/TRADING-CALENDAR.md)。

## 本地运行

使用满足锁文件依赖的受维护 Node.js LTS 与 npm；核验时 Node 22 / 24 仍处于 LTS，后续升级先查 [Node 维护状态](https://nodejs.org/en/about/previous-releases)。SQLite 依赖原生 `better-sqlite3` 绑定，切换 Node 版本后应重新安装依赖。

### 1. 配置并启动后端

首次本地配置时，将 `backend/.env.game.example` 复制为 `backend/.env.game`；已有配置不要覆盖。后端命令从 `backend/` 运行，因为 `.env` 相对于工作目录读取。自行设置 `JWT_SECRET`、`JWT_REFRESH_SECRET` 和 `ADMIN_PASSWORD`，不要沿用示例占位值或生产凭证。

本地交易所日历模式使用以下配置：

```dotenv
NODE_ENV=development
DB_TYPE=sqlite
DB_SYNCHRONIZE=true
PORT=8000
TICK_INTERVAL_MS=60000
SANDBOX_FAST=false
FORMAL_CONTINUOUS_SIMULATION=false
```

`DB_SYNCHRONIZE=true` 用于初始化本地开发数据库。生产表结构变更应使用经过审核的迁移。

已有 SQLite 游戏库关闭自动同步时，先备份，再从 `backend/` 对同一份游戏库运行下面两个增量迁移，然后启动新版本。

```sh
node scripts/migrate-account-work.cjs --db /path/to/game.sqlite
node scripts/migrate-stock-tips.cjs --db /path/to/game.sqlite
```

```bash
cd backend
npm ci
npm run build
npm start
```

首次启动生成历史数据，可能需要数分钟。后续启动恢复已保存的历史和运行状态。

### 2. 构建并启动统一工作台

在另一个终端，从仓库根目录执行：

```bash
cd remaster
npm ci
npm run build
npm run start:formal
```

打开 **[http://127.0.0.1:8321](http://127.0.0.1:8321)**，本地游玩可选「游戏账号登录」或「注册游戏账号」，然后选择区服。适配服务默认连接 `http://127.0.0.1:8000` 的游戏后端。测试主站登录时，需配置站点身份服务，并使用可以接收主站会话 Cookie 的可信游戏域名。

### 第一局与成功验收

保持两个服务终端运行。先打开 `http://127.0.0.1:8321/api/v2/health`，应返回 `healthy: true` 与 `ledger: "legacy-authoritative"`；这只证明适配服务能访问后端，不代替交易验收。访问工作台和登录时保持同一主机写法，不混用 localhost 与 127.0.0.1。

注册本地测试游戏账号、选区服，再点选股票，确认图表、现金与持仓能加载。在模拟开市时，按界面规则提交一笔资金范围内的小额订单，查看委托状态及实际成交/持仓变化。限价未成交可能只是条件未满足，休市也不应期待立即成交。刷新页面后确认账号与区服一致；试验加速或重置时使用独立开发数据库。

端口占用时先辨认占用进程，或换空闲端口并同步相关配置；健康检查失败先看后端终端及 `REMASTER_IDENTITY_URL`；来源校验失败核对浏览器地址与 `REMASTER_ALLOWED_ORIGINS`；原生 SQLite 绑定错误先核对 Node 兼容性并按锁文件重装依赖。`npm ci` 会替换 node_modules，要在对应项目目录运行。[npm ci 官方说明](https://docs.npmjs.com/cli/v11/commands/npm-ci)。

### 配置参考

| 配置项 | 用途 |
| --- | --- |
| `SQLITE_PATH` | 后端账本数据库，开发默认 `./data/stockgame.db` |
| `TICK_INTERVAL_MS` | 每个交易分钟对应的真实毫秒数，正常速度为 `60000` |
| `SANDBOX_FAST` | 显式允许沙盒加速时钟 |
| `FORMAL_CONTINUOUS_SIMULATION` | 默认 `false`，按现实交易所时段运行；`true` 显式开启连续开发回放 |
| `REMASTER_IDENTITY_URL` | 适配服务连接的后端/认证服务地址，默认 `http://127.0.0.1:8000` |
| `REMASTER_PORT` | 统一服务端口，默认 `8321` |
| `REMASTER_ALLOWED_ORIGINS` | 逗号分隔的可信浏览器来源 |
| `REMASTER_SITE_ORIGIN` | 适配服务身份桥使用的来源 |
| `REMASTER_COOKIE_SECURE` | HTTPS 部署时启用安全 Cookie |
| `UNIFIED_COMMAND_DB` | 适配服务命令幂等数据库路径 |

网页构建默认使用 `/`。需要其他路径时，在构建前设置 `REMASTER_WEB_BASE`。PowerShell 写法为 `$env:REMASTER_WEB_BASE='/'`。

## 架构

```mermaid
flowchart LR
    Player[浏览器工作台] --> Adapter[统一 API 与会话适配服务]
    Adapter --> Core[游戏核心：账本、撮合、行情]
    Adapter --> Identity[外部站点身份服务]
    Core --> Identity
    Core --> Ledger[(stockgame.db)]
    Adapter --> Commands[(formal-commands.sqlite)]
```

| 路径 | 职责 |
| --- | --- |
| `backend/` | NestJS 后端：账户、认证、交易、行情、风控、基金与赛季 |
| `remaster/apps/web/` | React/Vite/ECharts 工作台 |
| `backend-go/` | 正式 HTTP/SSE 与游戏会话适配；资金写入委托给 NestJS 游戏核心 |
| `remaster/apps/game-api/` | 可选 Node 兼容入口，使用 REST/Socket.IO 传输 |
| `remaster/packages/domain/` | 共享类型、股票目录和独立模拟组件 |
| `remaster/tooling/` | 构建工具、目录导入和研究工具 |
| `frontend/` | 保留兼容用途的旧前端，不是统一游戏的主入口 |
| `docs/` | 架构、API、研究、迁移和验证报告 |

主要技术为 TypeScript、React、Vite、ECharts、NestJS、TypeORM、SQLite 和 Socket.IO。适配服务的命令数据库保存幂等记录，不是第二套资产账本。

站点身份、OAuth、博客、邮箱、私信、资源、游戏厅绑定和云存档已从游戏源码移到独立站点后端。StockGame 仅保留外部身份客户端与游戏账号映射，两者分库，游戏不持有站点签名私钥。参见[边界与切换要求](docs/SITE-SEPARATION.md)。本地拆分尚未切换线上部署。

## API 与策略接入

已认证区服会话可使用：

| 接口 | 用途 |
| --- | --- |
| `GET /api/v2/state` | 账户与行情快照 |
| `GET /api/v2/history/:symbol?interval=1m` | 当前区服标的的蜡烛历史 |
| `GET /api/v2/book/:symbol` | 可见盘口深度 |
| `POST /api/v2/commands` | 交易及账户命令，使用 `Idempotency-Key` |
| `GET /api/v2/events?market=CN` | Go 适配器的实时 SSE 快照 |
| Socket.IO `/v2` | 可选 Node 兼容传输 |

请求仍受认证、区服、资金、费用和交易规则约束。v2 契约见[适配控制器](remaster/apps/game-api/unified-controller.ts)，后端接口见 [API 文档](docs/API.md)。仓库另提供[机器人示例](backend/scripts/quant-bot.js)和[回测 CLI](backend/scripts/backtest.js)。

## 验证

```bash
# 后端
cd backend
npm run build
npm test -- --runInBand

# 统一工作台，接续上方 backend/ 目录
cd ../remaster
npm run verify
```

执行 `git config core.hooksPath .githooks` 启用提交检查。仓库 CI 覆盖后端和旧前端检查；统一工作台提供自己的构建、类型检查和测试命令。市场回归及研究结果保存在 `docs/`。

## 部署与数据

[unified-compose.yml](remaster/deploy/unified-compose.yml)描述线上适配服务，依赖已有后端和 Docker 网络。部署到其他环境时，需要核对主机名、可信来源、HTTPS Cookie、挂载和网络名称。

- 后端账本及 WAL/SHM 文件、适配服务命令库使用持久存储，迁移或重置前保留一致的备份。
- 配置强认证密钥和管理员密码，不把 `.env`、凭证、玩家数据库或原始数据提交到 Git。
- 更新时保持前端、适配服务和后端契约兼容。
- 生产结构变更优先使用验证过的迁移，不依赖自动同步。

**2026-10-12** 的公测重置保留了账号和区服 ID，清空公测资产及行情状态。这是主动重置，不是正常重启行为。操作边界见[重置与回退说明](docs/PUBLIC-BETA-RESET-20261012.md)和[统一架构说明](docs/UNIFIED-FORMAL-20261011.md)。

## 许可证

[PolyForm Noncommercial License 1.0.0](LICENSE)。非商业使用、修改和再分发须遵守许可证，商业使用需要另行授权。保留必要的版权和许可声明。
