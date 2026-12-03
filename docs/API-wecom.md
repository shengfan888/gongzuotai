# 企业微信接入：备案前开发批次

本页保留早期接入批次的历史边界；其后 0.3 已补齐聊天界面和状态回读，当前范围以 [0.3 交付记录](wecom-capabilities/STAGE2-REVIEW.md) 为准。

更新：2026-11-28。用户计划于周一（2026-11-30）准备会话存档备案材料；这是准备计划，不代表审核已通过。机器人不在本批范围。

后续开发设计见 [企业微信独立能力项目](wecom-capabilities/README.md)：将日程、会话存档、微信客服、审批查询分成可组合模块，包含版本化契约、工作台/ClawBot 接入和验收矩阵。该文档描述待实施目标；本页仍记录当前工作台已有实现。

同日后续已落地 [聊天执行后端 0.2](wecom-capabilities/CHAT-EXECUTION.md)：独立接入包、绑定与指令回执 API、现有任务命令适配及外部状态投影。真实收发默认关闭；存档原生解密/媒体、Agent 模型和前端界面仍按专项批次推进。

本批已经实现服务端配置检查、十类只读联调、企微身份绑定 API、自建应用 XML 加密回调收件箱，以及经典存档加密记录采集。默认关闭真实接入。业务状态不会因配置字段齐全而自动变成“已验通”。完整当前功能和上限见 当前功能、限制与上限（企业内部核对资料，保存在本地交接包）。

## 实现与尚未接通的边界

| 部分 | 本批实现 | 尚需完成 |
|---|---|---|
| 配置 | 开关、缺失项、配置待验状态；演示环境禁止真实接入 | 在独立 live 环境交付真实凭证、固定出口 IP 和分项授权 |
| 官方 API 客户端 | 固定官方 HTTPS 主机、每应用 Token 缓存、并发合并、过期后一次刷新、超时和错误脱敏 | 真实网络和应用授权验收；当前只有十类只读操作 |
| 身份绑定 | 已登录工作台账号发起 OAuth、state 绑定账号、单次消费、企业成员与应用可见范围校验、一对一映射、撤销 | 账户页面的绑定按钮与回跳交互尚未制作；未提供企微直接登录/自动开账号 |
| 回调 | SHA-1 验签、AES-256-CBC/32字节填充、CorpID/时效校验、原样 GET 验证、数据库提交后 HTTP 200 空应答 | 公网 URL 配置；业务事件分类与消费尚未连接 |
| 回调存储 | 正文用 APP_SECRET 派生密钥加密，按企业和正文散列去重，只返回汇总 | 业务消费者还需按 MsgId/事件业务标识做幂等；当前不执行聊天内容中的命令 |
| 存档 | SDK v3/v4 桥接、Uint64 字符串游标、有界拉取、并发租约、加密原始记录持久化、事务回滚与恢复 | 备案、权益/范围/同意、可信 IP、官方 SDK 原生库；未完成明文解密、媒体采集、检索和业务提取 |
| 消息、文档、审批等写操作 | 此批没有对外写适配 | 按明确对象和真实业务逐项开发、授权、验收；不把只读成功当作送达或写成功 |

这是一批可运行、可验证的接入基础，不是全部企微业务功能已上线。

## 配置和部署

配置项已加入根目录 `.env.example`。真实值仅进入服务端密钥管理，不使用 `NEXT_PUBLIC_` 前缀。脚本读取进程环境，不自动载入开发机的 `.env.local`。

应用接入要求：`APP_MODE=live`、`WECOM_ENABLED=true`、`WECOM_CORP_ID`、`WECOM_AGENT_ID`、`WECOM_APP_SECRET`。回调另需 `WECOM_CALLBACK_TOKEN` 和 `WECOM_CALLBACK_AES_KEY`；身份绑定另需 `WECOM_OAUTH_REDIRECT_URI`，必须为无查询参数、无片段的 HTTPS URL，并在企微应用中正确配置可信域名。

迁移为 `030_wecom.sql`，按项目既有迁移流程由数据库所有者执行。没有修改或自动迁移当前运行的本机业务数据库，本批测试使用内存数据库。生产部署前按既有流程备份，运行迁移后再启动新版本。

```powershell
npm run wecom:check
```

检查只读取配置，不申请 Token、不打开数据库、不访问企业微信、不发送消息。当前执行结果为 `disabled`，应用和存档凭证均待配置。

管理人员需要独立权限 `integration.wecom.manage`，并且当前工作身份为 `ops`。可信服务器控制台的既有授权脚本新增 `--wecom-manage` 参数；本批没有给任何真实账户授予该权限。该脚本沿用原有“按参数重设岗位权限并撤销会话”的行为，执行时应保留该人员所需的其他授权参数。

## 服务端入口

延续现有响应 `{data,meta:{request_id}}` 和 `DomainError` 错误契约。除企微签名回调外，POST 必须通过现有同源检查和登录验证。

| 方法与路径 | 权限 | 行为 |
|---|---|---|
| `GET /api/v1/wecom` | 企微集成管理权限 | 配置状态、只读操作清单、最近20条检查、回调条数、存档游标；不返回凭证或聊天正文 |
| `POST /api/v1/wecom/probe` | 同上，且非演示账号 | 在真实授权范围内执行一个登记的只读操作，返回计数摘要，保存审计结果 |
| `GET /api/v1/wecom/binding` | 已登录本人 | 本人的企微身份映射和状态，不增加工作台角色 |
| `POST /api/v1/wecom/binding/start` | 已登录本人、非演示 | 创建10分钟 state 并返回 `authorization_url`、`state`；同一账号每10分钟最多5次 |
| `POST /api/v1/wecom/binding/complete` | 发起绑定的本人 | `{code,state}`；校验归属和一次性状态，兑换身份、确认成员可读/激活并绑定 |
| `POST /api/v1/wecom/binding/revoke` | 已登录本人 | 撤销当前配置企业的本人映射和未完成授权；延迟到达的兑换结果不能恢复绑定 |
| `GET /api/integrations/wecom/events` | 官方签名 | 解密 `echostr` 并直接返回原字符串，无 JSON 包装、BOM 或额外换行；不访问数据库 |
| `POST /api/integrations/wecom/events` | 官方签名 | 接收 XML 外层 `Encrypt`，验签解密并持久化；提交后返回 HTTP 200 空串；不产生回复或自动业务动作 |

> 企业实际授权、席位、范围与后台配置请由部署方核对；内部租户观察记录未公开。

### 十类只读联调

请求例：`{"operation":"customer.groups","params":{"limit":1}}`。不允许传任意 URL、任意 CGI 路径或写操作。返回数组计数和是否还有下一页，不返回客户、邮件或文档内容；小样本通过不代表已完成全量分页同步。

| operation | 请求参数 | 官方能力 |
|---|---|---|
| `app.get` | `{}`，AgentId 取服务端配置 | 读取自建应用 |
| `department.list` | 可选部门 `id` | 读取授权部门列表 |
| `member.get` | `userid` | 读取授权成员 |
| `customer.followers` | `{}` | 客户联系使用成员 |
| `customer.list` | `userid` | 该成员可见的客户 ID 列表 |
| `customer.groups` | `limit`、可选 `cursor` | 客户群列表 |
| `approval.template` | `template_id` | 审批模板详情 |
| `document.info` | `docid` | 文档基础信息 |
| `drive.files` | `spaceid`、`fatherid`、可选 `start/limit/sort_type` | 微盘目录；根目录 fatherid 按官方要求填 spaceid |
| `mail.ids` | `begin_time`、`end_time`、可选 `cursor/limit` | 应用邮箱收件 ID 列表 |

本地联调保护上限：每账号每分钟10次；可分页的本批操作默认1条、最多100条；邮件联调窗口最多1天；HTTP 10秒超时、响应最多2 MiB。以上是**本项目的联调限制**，不是企微官方上限。普通接口的 `errcode != 0`、HTTP 失败或网络异常均不能记为成功；日志不记录带 Token/Secret 的请求 URL 或原始上游错误。

Token 在单进程按应用配置缓存；当前实现不是跨进程共享 Token 服务。扩到多实例时应统一凭证刷新与全局限流，不能依赖本模块的进程内缓存处理整个集群。

回调密文依赖 APP_SECRET 派生密钥；备份与密钥应分别安全保管。轮换 APP_SECRET 前需要处理既有密文迁移，不能直接丢弃旧密钥。当前收件箱只接收和保留，未提供明文查看或自动保留期清理。

## 经典会话存档采集

生产采集另需全部满足：

- `WECOM_ENABLED=true` 且 `APP_MODE=live`。
- `WECOM_ARCHIVE_ENABLED=true`、`WECOM_ARCHIVE_APPROVAL_CONFIRMED=true`。后一个值是运维确认开通条件完成的开关，不是腾讯审核回执。
- `WECOM_CORP_ID`、`WECOM_ARCHIVE_SECRET`、官方原生库绝对路径 `WECOM_ARCHIVE_SDK_PATH`。
- 明确的 `WECOM_ARCHIVE_SDK_VERSION=3` 或 `4`；v4 的 Init 使用第4个证书参数，选填 `WECOM_ARCHIVE_CERT_PATH`。不自动猜版本，不支持 v2。
- 可运行的 Python 3，默认命令 `python`，可通过 `WECOM_ARCHIVE_PYTHON` 指向实际解释器；相应官方库及动态依赖由运维安装。当前容器镜像未增加 Python/原生 SDK，不宣称容器已能采集。

```powershell
npm run wecom:archive -- --once
```

每次仅拉取100条以内的一个批次；基础模块支持1—1000条。凭证通过子进程 stdin 传入，不进入命令行。桥接仅调用官方 `GetChatData`；v3/v4 ABI 根据配置选择，未下载或运行真实 SDK。原生库调用超时15秒，子进程45秒，响应大小32 MiB上限；无代理配置支持，需要代理的部署需另行接入。

游标以十进制字符串传递并存为 `numeric(20,0)`，不将 Uint64 转成 JavaScript 浮点数。采集取得2分钟租约，网络请求在数据库事务外执行，批次记录和游标在同一事务提交。失败、乱序、重复消息编号、历史冲突或租约失效均不推进游标；只清理自己持有的租约。

数据库只保存企微给出的加密消息、公钥版本和加密随机密钥；没有解密私钥，也没有对外暴露档案读取接口。`content_state=encrypted_only` 表示加密数据已保存，**不表示明文、媒体、同意过滤或AI需求提取已完成**。原始存档的访问、保留、删除、密钥轮换与合规审计应在启用明文处理前完成设计。

当前仅提供手动单批采集；没有创建定时任务或启动后台轮询。正式运行时需安排连续拉取、积压及5天窗口告警，并补齐断档监测、媒体处理和独立归档备份。SDK方法及窗口以 [会话内容接口](https://developer.work.weixin.qq.com/document/path/91774)、[存档FAQ](https://developer.work.weixin.qq.com/document/path/91552) 为准。

## 实际验证

- `npx tsx --test tests/wecom.test.ts`：8项通过；覆盖官方互操作向量、加密收件箱、鉴权、真实HTTP路由响应、Token刷新、身份重放/撤销、Uint64与批次回滚。
- `python -m unittest discover -s tests -p wecom_archive_bridge_test.py -v`：4项通过；用替身动态库验证 v3/v4 Init 参数、资源释放、错误分支和 Uint64。不是原生SDK实网测试。
- `npm run typecheck`：通过。
- `npm run build`：原工作目录因已有预览占用 `libvips-42.dll` 失败；相同代码在 `.data/wecom-development-2026-11-28/build-validation/` 独立副本完成 Next.js 生产构建，未停止现有预览。
- `npm run wecom:check`：实际返回关闭及缺配置状态，没有向企微发起业务请求。

本批没有前端页面修改，因此没有声称完成桌面/手机界面验收。未部署服务器、未修改真实后台配置、未授予真实账号权限、未发送消息/邮件/邀请、未运行实际存档采集。备案完成后仍需创建应用并逐项取得真实成功或失败回执。
