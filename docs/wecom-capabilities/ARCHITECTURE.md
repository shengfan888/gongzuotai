# 架构与模块边界

本项目采用模块化服务：HTTP API 与后台 worker 使用同一业务内核、同一契约；原生存档 SDK 在独立进程运行。服务不依赖 Next.js、React、工作台 SQL 表或工作台 Cookie，可被其他已授权系统调用。

## 结构与职责

以下是完整目标目录。当前 0.2 运行实现位于 packages/wecom-capabilities，已按协议、存储、执行引擎、渠道适配、轮询和 HTTP 服务分文件；工作台侧为独立适配文件。完整模块拆分仍按此边界继续：

```text
wecom-capabilities/
  packages/contracts/        # 能力描述、输入输出、事件、错误
  packages/core/             # 连接、授权接口、限流、幂等、任务、审计
  packages/providers/wecom/  # Token、HTTP、XML回调、SDK桥接
  packages/modules/calendar/
  packages/modules/archive/
  packages/modules/customer-service/
  packages/modules/approval/
  packages/adapters/workbench/
  services/api/
  services/worker/
  native/archive-worker/
  migrations/
  fixtures/
```

| 层 | 拥有的职责 | 不持有的职责 |
|---|---|---|
| contracts | 稳定的数据类型、操作名、事件类型和版本 | 业务实现及凭证 |
| core | Connection、Grant、队列、租约、限流、收发件箱、审计 | 客户是否已付款、项目是否成交 |
| provider | 官方认证、平台 HTTP/SDK、验签和原始错误归类 | 工作台角色授权 |
| capability module | 该功能的状态、官方约束、标准化资源和操作 | 跨模块直接读表或调用其他模块私有函数 |
| workbench adapter | 项目映射、身份授权决策、领域事件转工作台命令 | 伪造平台结果 |
| agent runtime | 理解请求、选择获准工具、生成可追溯草稿 | 签发自身权限、读取 Secret、绕过审批或直接改业务库 |

```mermaid
flowchart TD
  W[工作台页面与业务服务] --> B[工作台适配层]
  A[独立 agent] --> T[工作台工具网关]
  T --> B
  B --> API[能力服务 HTTP API]
  API --> C[连接 授权 幂等 限流 审计]
  C --> M[日程 存档 客服 审批查询]
  M --> P[企微 HTTP 回调 SDK 提供方]
  P --> Q[企业微信]
  Q --> IN[验签回调与持久收件箱]
  IN --> WK[后台消费者与补偿同步]
  WK --> M
  M --> OUT[事务事件发件箱]
  OUT --> B
  CW[微信 ClawBot 官方插件] --> A
```

图中事件发件箱由工作台适配器按游标读取；它与给客户发消息的出站队列是两类记录。业务映射只保留不透明的 host resource ref，不把工作台外键放进独立数据库。

## 连接是授权和隔离的最小配置单元

`tenant_id` 是本服务的客户隔离域；`connection_id` 关联 provider、企业标识、应用标识、凭证引用、回调配置、模块授权、启停状态。首版可以只服务晟帆一个租户，但所有表、任务、索引和请求均带租户键。

同一企业可配置多个自建应用。Token 缓存键至少包含 tenant、provider、企业、credential_ref 及凭证版本，不仅用 CorpID。每个模块明确使用哪个连接，不能把一个权限不足的请求自动换成另一个权限更大的 Secret。

存档凭证独立于普通应用。一个企业的存档数据流只允许一个有效采集者，流标识绑定 tenant + CorpID + archive，不能因 Secret 轮换或新增 connection 而从头建立第二条并行流。首版禁止同一外部企业标识在不同 tenant 中重复登记；未来需要共享时必须另设计数据授权，不能绕过隔离。

回调 URL 带不透明 connection_id 和 callback_id，从受控注册表找到对应 Token/AES key/CorpID/允许 AgentID；请求正文和 URL 参数不能自己选择密钥。现有单一全局回调配置仅能承接当前已配置应用，不能直接复用于所有模块。

## 模块接口与兼容要求

| 插件入口 | 责任 |
|---|---|
| describe | 返回模块版本、契约版本、操作、输入输出 Schema、权限、事件、限流键、所需功能标志 |
| readiness | 分开检查配置、凭证、权益、授权、网络和真实验证；返回原因与证据时间 |
| query | 执行已登记只读操作，返回数据范围与新鲜度 |
| planCommand | 检查当前授权、额度、版本、对象、输入，形成不可随意改目标的执行计划 |
| executeCommand | 执行队列中的计划，返回确认程度；未知结果进入核对 |
| ingest | 把已验签原始输入转为持久、去重的模块资源和领域事件 |
| reconcile | 补偿轮询、乱序修正、未知写结果核对、游标恢复 |
| health / shutdown | 停止领取新任务、保留游标，释放或让租约安全过期 |

注册表只加载部署时显式允许的模块。请求不能提交模块代码、文件路径、任意 URL 或 CGI 路径。一个模块失败，只熔断对应连接/能力；存档 SDK 崩溃不应拖垮审批查询或 HTTP 回调。

后续接入邮件、通讯录、微盘等时，新增模块、Schema、权限和验收用例；复用 core 和 provider，不修改既有操作含义。第三方/代开发模式使用独立凭证实现，不能在自建应用 Token 上增加字段假装获得服务商能力。

ClawBot 使用 `weixin` 命名空间和独立连接，若作为扩展接入，应实现渠道登录/轮询/发送/媒体接口，不继承企微 app_secret。首批通过官方 OpenClaw 插件承接渠道，由工具网关调用工作台；模型供应商、agent 框架和频道数量不成为企微服务的核心依赖。

## 运行拆分

API 处理鉴权、查询和命令入队；worker 处理分页同步、事件、重试和发送；archive worker 持有受控的原生 SDK 环境。正式使用 PostgreSQL 与私有对象存储，首版任务队列和租约可放 PostgreSQL；不先引入 Kafka 等额外设施。以后扩容可替换队列实现，事务发件箱与幂等契约不变。

工作台不直接暴露独立服务给浏览器：页面继续使用自身会话和同源校验，工作台后端再完成服务认证和用户授权断言。服务健康检查只返回必要状态，不暴露凭证、账号清单或业务正文。
