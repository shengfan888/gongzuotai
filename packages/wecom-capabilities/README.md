# 微信聊天接入与执行服务 0.3

独立 Node.js/TypeScript 包，通过签名网关调用工作台，不引用工作台业务 SQL 表。包含来源归一化、加密持久化、授权执行、回复队列、ClawBot 本人登录、独立 Agent 和日程/审批回读。工作台入口为“聊天协作” `/work/chat`。

完整启动顺序、权限、限制和恢复见 [0.3 执行文档](../../docs/wecom-capabilities/STAGE2-EXECUTION.md)，实际验证见 [0.3 校验记录](../../docs/wecom-capabilities/STAGE2-REVIEW.md)。本包实现 `/bridge/v1/*`；原先完整目标协议 `/v1/*` 仍是设计，不能混用。

## 安装和独立进程

Node.js 22.13+，在本目录执行：

```powershell
npm ci --ignore-scripts
npm run build
npm test
```

服务和 Agent 使用不同配置文件、不同进程：

```powershell
# 分别复制 service.env.example / agent.env.example 并填写必要配置。
npm start
# 第二个终端运行；默认 rules，不需要模型账号。
npm run agent
# 本人首次扫码配对时单独运行；需事先设置登录输出路径、存储密钥和协议版本。
npm run login:claw
```

脚本分别加载 `.env.service` / `.env.agent`；登录工具使用 `.env.service`。也可直接运行 `node dist/server.js` / `node dist/agent.js`，由进程管理器注入环境。服务默认监听 `127.0.0.1:18791`；Agent 无入站端口。本地已完成包内独立依赖安装和编译；目标机安装、真实 PostgreSQL、真实平台收发尚待验收。

## 配置关系

| 位置 | 必需项 |
|---|---|
| 服务 | `CHAT_DATABASE_URL`（独立库）、`CHAT_STORAGE_KEY`（独立 32 字节十六进制）、`CHAT_HOST_ORIGIN`、`CHAT_HOST_SECRET` |
| 服务连接/密钥 | `CHAT_CONNECTIONS_JSON`、`CHAT_SERVICE_KEYS_JSON`、`CHAT_PROVIDER_CREDENTIALS_JSON`；参考 [connections](connections.example.json)、[keys](keys.example.json)，可删去未使用条目 |
| 自动任务 | `CHAT_WORKER_ENABLED=true`；状态同步另需 `CHAT_STATE_SYNC_ENABLED=true`，各连接还需自己的开关 |
| 工作台 | `CHAT_BRIDGE_SECRET` 等于服务 `CHAT_HOST_SECRET`；`CHAT_BRIDGE_CONNECTIONS_JSON` 是相同连接登记；`CHAT_SERVICE_ORIGIN` 指向服务；控制 key/secret 对应 workbench 角色 |
| Agent | `CHAT_AGENT_SERVICE_ORIGIN`、`CHAT_AGENT_KEY_ID`、`CHAT_AGENT_SECRET`；密钥固定到一个 connection/peer |
| 可选模型 | `CHAT_AGENT_MODE=chat_completions`，另设 `CHAT_AGENT_MODEL_ENDPOINT`、`CHAT_AGENT_MODEL`、`CHAT_AGENT_MODEL_KEY`；使用 JSON 输出兼容端点，凭据不完整时退出 |
| 本人登录 | `CLAW_PLUGIN_VERSION`、`CLAW_LOGIN_FILE`、`CHAT_STORAGE_KEY`；`CLAW_ALLOWED_ORIGINS_JSON` 默认官方源 |

所有 Secret、令牌和模型密钥只保存在环境/秘密存储，配置 JSON 使用环境变量名引用：

```json
[
  {"connection_id":"state_demo","calendar_secret_env":"CALENDAR_APP_SECRET","approval_secret_env":"APPROVAL_APP_SECRET"},
  {"connection_id":"claw_demo","bot_session_file_env":"CHAT_CLAW_SESSION_FILE","allowed_origins":["https://ilinkai.weixin.qq.com"],"outbound_verified":false},
  {"connection_id":"kf_demo","app_secret_env":"CUSTOMER_SERVICE_APP_SECRET","outbound_verified":false,"kf_state_probe_verified":false}
]
```

`state_app_secret_env` 只作为同一应用同时获日程/审批权限时的回退，不是存档 Secret。`bot_session_file_env` 指向登录工具生成的加密文件；兼容的 `bot_token_env` 直引方式仍保留。

扫码产出的账号必须与连接 `account_id` 相同，返回 peer 填入 agent key。工作台还需要独立挑战绑定；平台登录不会自动授予业务权限。服务、Agent、工作台分别使用自己的最小配置，生产不要给 Agent 继承服务数据库或平台密钥。

`outbound_verified` 初始关闭，是受控出站放行标志。只有指定测试连接进入实网验收窗口时才打开；验证不通过立即关闭。页面始终区分平台受理与实际送达。客服还需单独核验状态预检并设置 `kf_state_probe_verified`。

## 数据迁移

工作台通过原迁移机制应用 `031_chat_bridge.sql` 和 `032_chat_sync.sql`。本包启动执行 [001](migrations/001_bridge.sql) 与 [002](migrations/002_agent.sql)，记录名称/SHA-256；已应用 SQL 被更改时拒绝启动。`001` 保留对原 0.2 库的兼容初始化，`002` 增加 Agent 任务/健康/回复和出站状态版本传播。测试验证了重复 migrate 不重复应用。

生产 schema 与运行账户拆分、备份恢复及数据保留需在目标环境验收。`002` 更改 outbox 约束，不能未经数据核对直接回滚旧二进制。存储密钥轮换尚无重封装工具，直接换密钥会导致旧密文不可读。

## 服务 API

全部是 POST。签名覆盖方法、完整路径、key_id、时间、nonce 和正文 SHA-256；头部为 `x-chat-key`、`x-chat-timestamp`、`x-chat-nonce`、`x-chat-signature`。使用 [protocol.ts](src/protocol.ts) 的 `sign(secret,path,body,Date.now(),key_id)`，每次新 nonce。

| `/bridge/v1/` 后缀 | 角色 | 正文/用途 |
|---|---|---|
| `events` | collector，固定连接 | `{record}`，存档为官方 SDK 解密结构 |
| `agent-jobs/claim` | agent，固定连接/peer | `{}`，领取一个 90 秒租约任务和授权上下文 |
| `agent-jobs/complete` | 同上 | `{message_id,lease_id,decision}`；decision 为 proposal/message/skip |
| `agent-jobs/fail` | 同上 | `{message_id,lease_id,error_code}`；有限重试 |
| `agent-health` | 同上 | `{mode,status,error_code?}`；运行状态 |
| `agent-inbox` / `agent-inbox/ack` | 同上 | 兼容旧外部 Agent：`{}` / `{message_id}`，最近 5 分钟文本，最多 20 条 |
| `proposals` | 同上 | 兼容旧接口 `{message_id,call:{tool,input}}`，仍只能提案 |
| `intents/get` | 同上 | `{intent_id}`，再次核验当前授权 |
| `workbench-control` | workbench | `{intent_id,actor_id,action:"confirm"或"cancel"}` |
| `workbench-status` | workbench | `{bindings:[{connection_id,peer_id}]}`，最多 30，工作台先裁剪本人的绑定 |
| `tick` | worker | `{limit:20}`，允许 1—100 |
| `poll` | worker | `{connection_id,max_pages:5}`，允许 1—10 |
| `states/sync` | worker | `{connection_id,kind,source_id}`，兼容单来源回读 |
| `states/tick` | worker | `{limit:10}`，允许 1—20，领取到期来源并回读/完成 |

`agent-health` 的 mode 为 `rules` / `chat_completions`，status 为 `ready` / `working` / `degraded`。decision 严格类型见 [agent-jobs.ts](src/agent-jobs.ts)。旧 inbox 接口供兼容接入，同一 peer 不同时运行新旧两套消费程序。`GET /health/live` 仅表明 HTTP 进程可达，不表明业务授权或平台已就绪。

## 已实现边界

自然语言 Agent 仅处理本人 ClawBot 的新文本，且只允许项目摘要、任务状态、新建待办、日程状态、审批状态五种工具。所有 Agent 提案需要确认；澄清建议不代表业务已经执行。规则模式不调用模型，模型模式已接入可配置的独立运行时，但本轮只使用合成模型联调。

日程和审批通过独立 `wecom.state` 连接按已关联来源定期同步；默认 300 秒、可配置 60—86400 秒。页面可暂停、恢复、立即排队；失败保留上次状态。日程取消依据明确 status，审批源状态不改变付款/签署。本批没有原生回调分派、全量历史扫描或日程写操作。

存档保留入口并默认关闭，原生 SDK/RSA/同意状态/持续转发尚待备案后接通。非文本保留原始结构与媒体元数据，尚不下载文件、转写语音、OCR 自动执行或做跨聊天全文检索。原群回复不由存档提供。

ClawBot 使用官方客户端协议兼容适配；同账号只能选一个轮询 owner。版本与账号准入需实网验证。微信客服仍要求明确用户请求、有效回复机会、状态预检和发送配额。长期保留/删除传播、密钥重封装、全局配额、备份恢复和目标部署监控仍是生产放行工作，不用本地测试替代。
