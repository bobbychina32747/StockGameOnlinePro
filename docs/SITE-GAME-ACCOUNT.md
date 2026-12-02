# 游戏接入站点账号

2026-11-10：站点实现已从游戏源码拆到独立本地项目，线上切换尚未执行。当前接口边界和配置以 [SITE-SEPARATION.md](SITE-SEPARATION.md) 为准。下面原有映射迁移仅用于尚未建立 users.identityId 的历史数据库，不应重复初始化账号或资产。

游戏使用现有站点身份服务、域级 HttpOnly `sid` Cookie 和 10 分钟 Ed25519 访问令牌，不新增第三套账号密码。站点登录后，通过站内 `/api/auth/identity/game-return` 跳转回游戏；回跳目标采用完整 origin 白名单，不把令牌放进 URL。主站只把 `/api/auth/identity/` 转发给本机身份服务，其余 `/api/` 仍转发到旧云后端，因此回跳必须使用身份路径。

## 玩家流程

- 有效的游戏会话会恢复原区服。没有游戏会话时，新旧客户端都会检查主站登录状态。已在主站登录的玩家打开游戏或新标签页后直接选区。
- 没有站点会话时，玩家可以前往 `bobbycn.cc/login/`，完成后回到游戏。游戏账密入口也可单独使用。
- 首次游玩的玩家在选区页面确认后创建角色。有原进度的玩家先选绑定旧游戏账号，验证旧账密后再进入所选区。打开游戏或切换选项本身不会创建角色。
- 老玩家：选择绑定旧游戏账户并验证旧用户名、密码。绑定只增加站点身份映射，不更改用户 ID、角色、资金、持仓或历史。
- 同名账号不自动合并；已经绑定的身份或游戏账号不能被另一绑定覆盖。创建新账户后不能直接用旧账户覆盖绑定。
- 正式版退出时撤销当前区服会话。旧客户端另有“退出站点账号”，该操作会退出共享的站点身份。
- 进入游戏后可在顶部直接切换 CN、HK 或 US。站点账号和游戏账号都能回到各自的区服角色，原区资金、持仓和订单保存在原账本。

## 接口与鉴权

- `POST /api/v2/auth/switch-realm` 使用当前角色的会话，正文只需目标 `market`。服务端按已验证身份选择目标角色并返回角色会话，沿用原登录方式和到期时间。刷新使用当前标签页所选区服的角色 Cookie。

- 正式版 `POST /api/v2/auth/site-status` 在选区前检查站点 Cookie，返回绑定状态和可选的显示名。旧适配器缺少此路由时，客户端通过同域 `GET /api/auth/identity/me` 确认站点会话，选区时再确认绑定状态。两条路径都在玩家确认后申请角色会话。
- `POST /api/auth/site-session`：Cookie 鉴权，默认返回已有游戏会话或 `needsAccountSetup`；只有 `{create:true}` 才创建账户。
- `POST /api/auth/site-link`：Cookie 鉴权及旧账号密码证明，返回绑定后的站点令牌和安全的游戏用户信息。
- `GET /api/auth/identity/game-return?origin=...`：固定 origin 白名单跳回 `/login`；游戏后端保留 `/api/auth/site-return` 别名。
- HTTP 与 WebSocket 均把已验签的站点 `sub` 映射为本地游戏用户 ID。HTTP 请求和 WS 建连检查站点会话撤销、身份状态及游戏账号状态。
- 不接受第三方 OAuth 客户端的访问令牌直接访问交易账户。
- 返回令牌的响应禁止缓存；站点 Cookie 请求不携带缓存的游戏 Bearer，防止错误地把游戏 JWT 当作站点会话令牌。
- 绑定复用旧账号防爆破计数，接口受 IP 限流及浏览器来源白名单约束。

## 发布

先备份生产库并暂停后端写入，在具备 Linux `better-sqlite3` 依赖的容器中运行：

```sh
node scripts/migrate-site-game-account.cjs --db /app/data/stockgame.db
```

该脚本先建立 `.before-site-game-account.sqlite` 一致性备份，再增加 `users.identityId` 可空列及唯一索引。多条旧账号的 NULL 不冲突；不读取或批量修改旧玩家映射。脚本必须从宿主挂入容器，因为当前 Dockerfile 不复制 scripts 目录。

保持 `DB_SYNCHRONIZE=false`。站点后端独立持有身份数据库；游戏通过 SITE_IDENTITY_URL 调用其接口，不再共享身份表或签名私钥。游戏适配器通过 REMASTER_SITE_IDENTITY_URL 调用同一个身份权威。独立 staging/本地数据库需要自己的测试身份会话，不能拿生产 Cookie 直接访问另一份数据库。

回退代码可以保留新增列和当前数据，不自动恢复数据库备份，避免丢失发布后的玩家操作。已有绑定需要新版本鉴权逻辑；生产绑定开放后不要长期运行仅支持独立登录的旧版本。
