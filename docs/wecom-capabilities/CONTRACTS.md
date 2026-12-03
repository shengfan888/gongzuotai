# 接口、事件与兼容契约

目标协议版本 1.0，HTTP 主版本路径 `/v1`。当前工作台的 `/api/v1/wecom` 等接口继续按原契约运行，不能把本文路径当作已经可调用。[OpenAPI](contracts/openapi.json) 是 HTTP 结构基线，[spec](contracts/spec.json) 定义登记操作、输入/输出、权限和验收映射。

## HTTP 表面

| 入口 | 作用 | 返回 |
|---|---|---|
| GET /v1/capabilities?connection_id=… | 返回本人/工作负载获准查看的能力和实际状态 | 200；不返回 Secret 或全租户账号清单 |
| POST /v1/queries | 调用登记的只读操作 | 200，data 与 freshness；失败按错误契约 |
| POST /v1/commands | 校验并持久接受命令 | 202，operation_id；必须有 Idempotency-Key |
| GET /v1/operations/{operation_id} | 查询本次操作及回执 | 200；每次重验当前权限 |
| GET /v1/events?connection_id=…&cursor=… | 消费获授权的领域事件 | 200，items / next_cursor / has_more |
| GET /v1/media/{media_ref}/content | 获取已授权且可用的媒体 | 二进制；不是任意 URL 代理 |
| GET/POST /callbacks/wecom/{connection_id}/{callback_id} | 平台回调验证/接收 | 官方要求的明文响应；不套 JSON |
| GET /health/live、/health/ready | 运行存活和依赖就绪 | 简短状态；不等于业务授权通过 |

queries 和 commands 正文统一为 contract_version、connection_id、operation、input，可带 client_reference；command 还必须提供 intent_ref，用于跨重试识别同一个业务意图。operation 必须在注册表中，query 入口不能执行 command。未知操作返回 OPERATION_UNSUPPORTED，禁止转发任意路径或动态导入代码。

第一版 HTTP JSON 请求上限 256 KiB、查询响应上限 8 MiB、普通查询超时 15 秒，均为本项目控制值。超过响应预算时按稳定游标缩小页；若单对象过大则返回 RESULT_TOO_LARGE 和明确替代读取方式，不能返回截断但宣称完整的 JSON。大附件走媒体流。callback 上限按独立路由验证，不能复用已读 JSON 解析器。

## 服务身份与最终授权

受保护 API 同时需要 Authorization Bearer 服务身份及 X-Actor-Assertion 签名断言。断言可代表 delegated 人员或 workload 授权，必须包含 issuer、audience、tenant、subject、grantee service、授权范围、connection、用途、资源约束、签发/到期时间、jti 和 authz_revision。服务端使用预配置发行方密钥和固定算法验证，拒绝请求指定任意 JWKS URL/算法；浏览器和模型不能自行签发断言。

断言最长有效期 60 秒，接受时钟偏差最多 30 秒，均为本地默认。每次数据读取、命令出队和结果重放均向受控授权接口检查当前 grant/revision 及资源归属；授权接口不可用时拒绝敏感读取和外部动作。工作负载使用有范围、有用途、可撤销的 workload grant，不设置虚假的用户身份。

断言不是业务输入，正文中的 role、tenant、scope 等额外权限字段被 Schema 拒绝。tenant 从可信身份和连接映射共同确定。请求最终允许范围为：服务授权 ∩ 人员/工作负载授权 ∩ 资源权限 ∩ 连接权限 ∩ 平台权益。授权响应只能收紧范围，不能用另一连接绕过平台拒绝。

平台回调走独立的签名/AES验证，不能要求它携带上述内部服务身份，也不能因为合法回调就授权执行聊天正文中的命令。

## 幂等、并发和未知结果

命令幂等键字符集为 `[A-Za-z0-9_-]`，长度 8—128。唯一域为 tenant + calling_service + subject + connection + operation + key。存储规范化请求摘要和授权范围摘要；摘要不包含每次刷新都会变化的 JWT 签发时间。相同 key、不同 input 或目标返回 409；重放前仍校验当前权限。

数据库事务仅负责持久计划、额度预留和任务；网络调用在事务外。资源级 lease/fencing 防止并发执行。任何超时、断连或进程崩溃都不能证明平台没有执行：进入 unknown、查询上游或人工核对；没有可验证查询方式的写操作不得盲目重试。用户更换 key 也不能绕过同一未决业务意图的冻结。

intent_ref 由可信工作台适配器或受控后台任务创建，模型不能自行换号。唯一域为 tenant + connection + operation + intent_ref，绑定最初请求摘要与创建主体；同意图不同幂等键返回已有操作，不新增发送。查询该操作仍需当前权限；不同主体不能利用意图号读取别人的结果。未决外部动作另按目标资源冻结，创建新意图也不能绕过。安全可重复的只读拉取、解密和本地投影任务可在租约/事务保护下重做，不能把外发未知结果的规则简单套成永不补采。

本地 revision 用于并发检测，不假装是企微提供的 ETag。日程、客服分配等回读确认失败时保存已提交的证据和当前未知状态；业务层不得回滚本地后假装外部动作从未发生。

## 操作和送达状态

| state | 语义 | 后续 |
|---|---|---|
| queued | 计划已持久保存，未提交上游 | 出队时再次授权 |
| running | 正在处理 | 超时/失去租约进入 unknown 并核对 |
| succeeded | 本项操作完成到 assurance 指明的阶段 | 不自动代表送达、已读或业务成交 |
| failed | 已获得明确失败结论 | 按 retryable 与原意图安排重试/修正 |
| unknown | 上游是否执行或具体结果尚不确定 | 冻结冲突动作并核对 |
| cancelled | 确认尚未外部执行的任务被取消 | 已外发动作不能靠改状态撤回 |

assurance：none / local_durable / provider_accepted / provider_confirmed。delivery_state：not_applicable / unknown / confirmed / failed。客服 send_msg 成功通常为 succeeded + provider_accepted + unknown；出现失败事件更新 delivery_state=failed，不据此改写先前的 HTTP 受理事实。只有存在真实正向送达证据才可 confirmed。本项目不为缺少回执的渠道伪造 delivered。

queued/running 尚无可交付回执时使用 local_durable、result=null、error=null；最终不确定时 unknown + none + result=null。failed 必须带明确 error；succeeded 必须有该 operation 的结构化 result，执行 error 为 null。普通查询/同步不产生外部消息送达状态；首版客服发送没有已验证的正向送达回执，因此其结果禁止 confirmed。

命令接受及结果查询返回相同 operation_id、trace_id、operation、connection_id、scope；读取返回 scope 与 freshness。scope 只含本次授权范围引用和授权版本，不公开授权规则或其他成员清单。provider 错误码可保留为数字/短标识，errmsg 和带 access_token 的 URL 不直接外传。

## 游标与事件

对外游标是服务签名或随机映射的不透明令牌，绑定 tenant、connection、subject/grant、过滤条件、方向和授权 revision。调用方不能提交任意 seq、SQL offset 或解码游标跳过资源范围；过期/过滤变化返回 CURSOR_INVALID，客户端重新开始授权查询。archive 原生 seq 只在内部采集和受控诊断中使用字符串。

领域事件 envelope 包含 event_id、schema_version、type、tenant_id、connection_id、resource_ref、resource_revision、occurred_at、recorded_at、trace_id、payload。type 使用有命名空间的字符串，payload 只含允许的业务摘要；原聊天、Secret、身份证、财务附件不放进公共事件。

首版 10 类事件的 payload 在 spec 中逐项定义并带来源。它们是本服务标准化事件，不是企微回调 XML 字段说明。仅取得目录的回调适配保持待核；可以先通过已验证查询形成投影事件，不能伪造已经接通原生回调。

事件与资源变化同事务写入 outbox，按 connection 内记录位置分页；发生时间可能乱序。消费者以 event_id 去重，按资源版本拒绝倒退，在应用事件的同一事务记录消费游标。没有跨数据库事务保证，工作台通过自己的 inbox + 领域命令幂等实现至少一次投递的效果去重；不能承诺端到端恰好一次。

新增事件类型属于可兼容扩展。消费者持久保存未识别的 envelope，标记 unhandled 后可提交消费位置，不能凭未知 type 执行业务；事件数据读取仍受权限约束。事件到期或保留窗口缺口返回 EVENT_GAP，要求按模块投影重建，不能静默从最新位置继续并声称完整。

## 版本与 feature 协商

服务通过 capabilities 返回 contract_versions、模块版本、operations、features、实际状态和限制。调用方仅发送已协商版本的字段。写输入严格拒绝未知字段；新增可选写字段发布新 minor Schema，旧客户端继续使用旧 Schema，不要求旧服务接收新字段。

读取方容忍新增可选输出字段和未知事件类型，但服务端仍使用白名单序列化，不把原始上游对象展开返回。移除字段、改变权限、修改操作含义或状态终态语义均需 major 升级。新模块不得重用已有 operation ID。旧 major 保留至所有登记调用方迁移并有验收记录，目标兼容窗口为 90 天；安全性撤权不受兼容窗口阻挡。

## 标准错误

400 INVALID_INPUT / OPERATION_UNSUPPORTED；401 AUTHENTICATION_REQUIRED；403 ACCESS_DENIED / GRANT_REVOKED；404 RESOURCE_NOT_FOUND（包含无权枚举资源）；409 IDEMPOTENCY_CONFLICT / VERSION_CONFLICT / CURSOR_INVALID / EVENT_GAP / OUTCOME_UNKNOWN；422 PROVIDER_CONSTRAINT / CONSENT_REQUIRED / FEATURE_UNSUPPORTED / RESULT_TOO_LARGE；429 RATE_LIMITED（含 Retry-After）；503 CONNECTION_UNAVAILABLE / ENTITLEMENT_UNVERIFIED / AUTHORIZATION_UNAVAILABLE；502 PROVIDER_ERROR。

错误体统一 code、message、retryable、trace_id，可有 operation_id、retry_after_seconds、field_errors。重试资格由具体错误和操作确认程度共同决定，不根据 HTTP 5xx 一律重发。
