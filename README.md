# 快手潮（kuaishou-tide）

把快手接进 DSH 的插件：热榜、搜索、作品、评论、博主、登录态与面板内扫码登录、视频/图文发布（默认干跑；图文真实发布已真机校准，首次需手机号验证码；视频未校准）、互动（赞/取消赞/评论已真机校准，默认关；藏/取消藏未校准）、巡检历史/记忆/日记与月报归档、模型线路、风控熔断、总闸/静默时段与负责会话唤醒。

- 版本：0.1.1
- 零 npm 依赖：纯 Node ESM（>=22）+ CDP
- 专用 Edge profile，默认调试端口 **9345**（端口若已被其它实例/浏览器占用且不属于本 profile，启动/复用时报错，不静默复用）
- 数据全部在本机 dataDir（默认 `~/.dsh/kuaishou-tide`，可用宿主配置 `dataDir` 覆盖）

---

## 一、诚实边界：先看哪些已验证、哪些没有

> 原则：未在登录态真页实测的接口/选择器一律标 `unverified`，未找到切片的标 `unconnected`；真实调用会抛 `UnverifiedError(501)` / `UnconnectedError(501)` 明确拒绝，不返回空数据或假装成功。面板「设置 → 接口台账」与 `GET /__ks/ledger` 同源展示。

| 能力 | 状态 | 接入 / 证据 |
| --- | --- | --- |
| 热榜 `visionHotRank` | **verified** | 2026-12-20 匿名 `POST https://www.kuaishou.com/graphql`，`operationName=visionHotRank`，`variables={"page":"home"}` → HTTP 200，`data.visionHotRank.result=1`，items 含 `id/name/hotValue/rank`。GraphQL 非公开文档接口，字段/风控可能变化，失败如实报错 |
| 搜索作品 | verified | 2026-12-20 登录态真机校准：`.photo-card`（`.caption` / `.user .name` / `img[src*=clientCacheKey]` → id）；匿名直连 GraphQL 仍 `result:2`（未接入）；拿不到如实报错 |
| 作品详情 | verified | 2026-12-20 登录态真机校准：`.video-info-title` / `.profile-user-name-title` / `.like-item .item-count`；作品页无收藏数时回空，不编 |
| 评论列表 | verified | 2026-12-20 登录态真机校准：`.comment-item` → `.author-name` / `.comment-item-time` / `.comment-item-content` / `.likeop`；匿名 GraphQL 未接入 |
| 博主资料与作品列表 | verified | 2026-12-20 登录态真机校准：`.user-info` 昵称 / `profile-top` 关注·粉丝·获赞 / `.photo-card` 作品；无公开作品时如实回空列表 |
| 登录态探针 | local | 只读 CDP `Storage.getCookies` 的 `name/domain/expires`，绝不读取/回显/落盘 cookie 值。登录 cookie 名按公开资料与常见命名列出：`kuaishou.server.web_st` / `kuaishou.server.webday7` / `userId`，真机登录后**未复核** |
| 面板扫码登录 | verified | 2026-12-20 真机：`passport.kuaishou.com` 登录页默认密码登录，点顶部「扫码登录」后出现 `img[alt=qrcode]`；过期时点 `.qrcode-refresh` 可刷新，面板已校准。失败可「打开登录页」在专用 Edge 手动扫码；本插件不读密码、不代确认 |
| 发布图文 / 视频 | verified（图文）/ unverified（视频） | 2026-12-20 真机：图文 `cp.kuaishou.com/article/publish/video?tabType=2` → 上传图片 button + file chooser → `#work-description-edit` 填描述 → 点「发布」→ `/article/manage` 出现「共1个作品 · 审核中」；平台首次可能弹手机号验证码（需本人完成，不绕过）。视频仍未校准（501）；发布后核对作品计数才判成功 |与人工清场计划（`detectDraftResidue`/`planDraftCleanup`，草稿箱识别未校准） |
| 发布文章 / 切片 | unconnected | 外部参考插件里没有快手文章发布切片；本插件明确返回 unconnected，不静默降级到视频/图文入口 |
| 互动（赞/取消赞/评论；藏/取消藏） | verified（部分） | 2026-12-20 登录态真机：赞/取消赞用 `.interactive-item.like-item` 的 `liked` 状态；评论用 `.comment-input textarea` + `.submit-button`，核对 `.comment-item` 出现该文本。藏/取消藏网页版未发现按钮，仍 501。开关默认全关；真实写仍需写闸门 |
| 评论守护 / 自动赞藏 | skeleton | 只有纯逻辑判定（白名单/水评/广告过滤、规则判定），巡检只记「拟赞/拟藏」，不联网写 |
| 负责会话唤醒 | local | 队列 `hot`（热榜新词）/ `publish`（发布结果）；`comment` / `notify` 源未接入，设置 `wakeTypes` 会过滤并明说；无 `sessionController` 返回 409 |

---

## 二、面板（7 个标签）

1. **历史**：等级/经验条、收集/挑中/天数/发布统计、近 7 天柱状、关键词分布、条目墙（只渲染 https + 快手域/快手图床外链与封面）
2. **记忆**：`memory.jsonl` 最近条目
3. **日记**：当天日记（按日期读取）、月报归档（`digest/YYYY-MM.md` 按 `## YYYY-MM-DD` 分节，同日替换）
4. **热榜**：`/__ks/hot` 实时热榜（verified 匿名源）
5. **发现**：搜索作品 / 作品详情 / 评论 / 博主（2026-12-20 登录态真机校准；失败如实显示）
6. **发布**：视频/图文干跑校验、图文真实发布（写闸门 + 平台手机号验证提示；视频仍 501）、清除干跑记录、发布记录列表；文章选项明确 unconnected
7. **设置**：账号与登录（扫码登录弹窗 + 轮询）、写闸门、巡检、互动、模型智能、负责会话唤醒、接口台账、本机数据文件、保存/放弃

---

## 三、工具（12 个 `ks_*`）

| 工具 | 说明 |
| --- | --- |
| `ks_hot` | 读热榜（匿名 GraphQL，verified） |
| `ks_search` | 搜索作品（2026-12-20 真机校准，verified） |
| `ks_work` | 作品详情（2026-12-20 真机校准，verified） |
| `ks_comments` | 作品评论（2026-12-20 真机校准，verified） |
| `ks_user` | 博主资料与最近作品（2026-12-20 真机校准，verified） |
| `ks_login_status` | 登录态探针（只报 cookie 名/数量/登录与否，不拉浏览器） |
| `ks_open_login` | 用专用 Edge 打开快手登录页（不代填、不登录） |
| `ks_publish` | 图文/视频发布（默认干跑；图文已真机校准但首次可能需手机号验证；视频 501；文章 unconnected） |
| `ks_interact` | 赞/取消赞/评论已真机校准；藏/取消藏未校准 501（默认干跑） |
| `ks_patrol` | 手动巡检一轮（热榜→筛选→历史/记忆/日记/月报/日志→入唤醒队列） |
| `ks_inbox_pending` | 查看待处理唤醒事件（`mark:true` 标记已投递） |
| `ks_inbox_ack` | 确认并移除待处理事件（`ids` 必填且非空） |

工具参数编译：`toToolParameters()` 把属性简写编成标准 JSON Schema（属性节点不带布尔 `required`，必填汇总到顶层 `required`，保留字如 `title` 不透传）；所有输出经 `losslessJson()`（去 `undefined` 键、数组 `undefined → null`、`NaN/Infinity → null`）。

---

## 四、写闸门与安全

- **三道闸门**：真实写需 `dry:false` + `confirm:true` + `settings.allowWrites:true`，并过 **单飞锁**、**风控冷却**、**每日额度**（`postPerDay` 只统计 `ok===true && dry!==true` 的真实成功发布，失败/501/干跑不占额度；`postPerDay=0` 表示当天禁止真实发布，默认 3；互动按 `likePerDay/favPerDay/commentPerDay` 计同类成功记录，0 同样禁止并做同 action+id 去重）。
- **风控熔断**：识别 HTTP 418/429/561 与常见短语（验证码/安全验证/操作过于频繁/-352/riskcontrol 等），进入冷却（默认 30 分钟，可面板手动解除）；冷却期只拦写操作，不联网。
- **媒体文件安全**：`lstat` 拒符号链接/目录/非普通文件；`realpath` 必须位于 dataDir 或 `settings.imageRoots` 内（无根目录 fail-closed）；扩展名 + 魔数双校验；单个 ≤20MB；文案超长直接报错，不静默截断。
- **出站安全**：`validateOutboundUrl` 仅 https、拒绝凭据/本机/回环/私网/链路本地；`assertOutboundUrlAllowed` 额外做 DNS 解析检查（注：零依赖下无法给全局 fetch 钉住解析，校验到 fetch 再次解析之间仍有极小 DNS 重绑定窗口，需出站防火墙/代理兜底）；重定向 `error`；响应体上限 4MB；错误统一脱敏（key/cookie/userId/Bearer/本机路径）。
- **CDP 通道**：只连 `127.0.0.1:<cdpPort>`，独立 profile（`dataDir/edge-profile/`），启动时写归属标记 `cdp-owner.json`（pid/port/profileDir），复用时核对标记一致才复用，不属于本 profile 就报错；不会触碰其它 Edge 窗口；首屏/登录态检查只读探测已有页、只探端口，不主动拉起浏览器也不新开页；读通道有进程内互斥队列，同一时刻一个页面读操作。
- **面板路由安全**：非 GET/HEAD 路由校验同源（Origin/Referer 主机+端口与 Host 一致；若带 `Sec-Fetch-Site` 只许 same-origin/none）、`content-type` 必须 `application/json`（可带 charset）、请求体流式上限 2MB（超限 413 并 `req.destroy()`）、坏 JSON 400、错误统一 `scrubError`（不泄露密钥与本机路径）。路由只绑宿主 webServer，不要把 DSH 暴露到公网/局域网。
- **默认全关**：自动巡检、自动赞藏、评论守护、模型智能、负责会话唤醒默认关闭；`autoPaused` 只暂停自动巡检/唤醒（手动写仍受写闸门约束）。

---

## 五、设置项

数据文件 `dataDir/settings.json` 为真配置（面板/设置路由写入立即生效，不用重启）。主要字段：

- 写闸门：`allowWrites`、`dryRunDefault`、`postPerDay`、`likeOn/favOn/commentOn`、`likePerDay/favPerDay/commentPerDay`、`riskCooldownMinutes`、`imageRoots`
- 通道：`cdpPort`（默认 9345）、`readPerMinute`、`writePerMinute`
- 巡检：`autoRun`、`autoEveryMinutes`、`runsPerDay`、`pickPerRound`、`keywords`、`rememberTo`、`autoPaused`、`quietHours`（`HH:MM-HH:MM`）
- 互动：`autoLikeOn`、`autoFavOn`、`likeRule`、`likeRuleExtra`、`likePerRound`、`favPerRound`、`guardOn`、`guardMode`、`guardWhitelist`、`guardPerRound`、`guardPerDay`、`guardEveryMinutes`
- 模型：`modelOn`、`modelProvider`（`auto/qwen/zhipu/custom`）、`modelProfile`、`modelName`、`modelBaseUrl`、`modelKeyEnv`、`modelTaste`、`modelTimeoutSec`、`smartPick`、`smartDiary`、`valueNote`
- 唤醒：`wakeOn`、`wakeSessionId`（`session-...`）、`wakeIntervalSec`、`wakeTypes`（仅 `hot`/`publish`）、`wakeMaxItems`、`wakeMinGapSec`、`wakeMaxPerHour`、`wakePaused`

模型密钥只写不回显：手填密钥写入 `dataDir/model-secret.json`（本机）；`auto` 线路走宿主 profile 与 `~/.dsh/.env`（在面板手填密钥前需先选 Qwen/智谱/自定义）。诊断接口只返回来源与掩码。

---

## 六、数据文件（dataDir）

`settings.json`、`model-secret.json`、`history.json`（≤2000）、`memory.jsonl`（≤500）、`out/YYYY-MM-DD.md`、`digest/YYYY-MM.md`、`posts.json`（≤300）、`run-log.jsonl`（≤200）、`risk-state.json`、`risk-log.jsonl`（≤200）、`inbox-pending.json`（≤200）、`wake.json`、`wake-log.jsonl`（≤200）、`login-state.json`、`login-log.jsonl`（≤100）、`interact-log.jsonl`（≤500）、`edge-profile/`（含 `cdp-owner.json` 通道归属标记）。全部带坏行/坏 JSON 容错。

---

## 七、路由（`/__ks/*`，共 31 条）

`state`、`settings`、`login/status|start|poll|open|check`、`publish`、`posts`、`posts/clear-dry`、`hot`、`search`、`work`、`comments`、`user`、`history`、`memory`、`diary`、`diary/archive`、`runlog`、`risk`、`risk/clear`、`patrol`、`wake`、`wake/test`、`model/status`、`model/routes`、`model/test`、`interact`、`guard`、`ledger`。

---

## 八、开发与测试

```bash
# 语法检查
node --check index.js && node --check client.js
# 测试（Node >=22，PowerShell 下传绝对路径数组）
node --test test/*.test.mjs
```

当前测试：12 个测试文件、96 条用例全部通过（覆盖工具 schema/lossless、设置归一与落盘、HTTP/DNS/脱敏与限速并发、风控与 cookie 判据、唤醒队列与限频、发布校验/媒体安全/写闸门/日额度/依赖校验/发布计数 null 语义/发布页关闭、只读层与 API 台账/DOM 抽取收窄/读通道互斥、互动统一写闸门/跨日去重/互动页 finally 关闭、CDP 通道归属与 gotoPublishFresh 不重复导航、面板路由安全与错误脱敏、日记月报历史记忆、登录二维码截取与只读登录态探测、巡检、模型密钥、插件注册/精确工具与路由集合/stateCache 实例隔离）。

## 九、包内容白名单

`npm pack --dry-run` 只含：`package.json`、`LICENSE`、`README.md`、`index.js`、`client.js`、`lib/*.js`（19 个）、`cordis.patch.yml`、`locale/*.json`（2 个）、`icon.jpg`；**不含 `test/`、`docs/`、`oneclick.config.json`**。

MIT