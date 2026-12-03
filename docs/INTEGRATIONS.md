# 外部能力接入与验证登记

下表描述软件行为与正式启用条件。环境变量已填写、页面可以操作和真实渠道验收通过是不同状态。本仓库不包含生产服务密钥或真实客户资料；上线记录应逐项填写负责人、验证日期和证据。

企业微信已完成备案前第一批服务端开发：配置检查、十类只读联调、本人身份绑定 API、加密回调收件箱、带游标和事务保护的存档加密记录采集。默认关闭，原生 SDK/真实应用授权/明文与媒体均未验通；见 [企微接入协议与验收](API-wecom.md) 和 当前功能限制表（企业内部核对资料，保存在本地交接包）。

四项能力独立成项目的开发基线、岗位拆分、兼容策略和文档校验见 [企业微信独立能力项目](wecom-capabilities/README.md)。它是后续实现依据，不改变下表已接通范围。

聊天入口的 0.2 后端实现与实际检查见 [执行方案](wecom-capabilities/CHAT-EXECUTION.md) 和 [验证记录](wecom-capabilities/EXECUTION-REVIEW.md)。已建立工作台绑定、任务执行和状态回执接口；真实平台接通范围仍须分渠道验收。

| 能力 | 当前实现与降级 | 配置或启用条件 | 真实验收证据 |
|---|---|---|---|
| 数据库 | 本地持久化 PGlite；生产 pg 适配器与 SQL 迁移 | `DATABASE_URL`，独立运行角色，备份目标 | 从空库迁移、权限与事务核对、隔离恢复记录 |
| 文件存储 | 持久化本地存储或 S3 兼容存储；受限下载 | `S3_BUCKET`、区域、可选端点、服务凭证 | 上传读取、撤权拒绝、未审文件不可公开、备份与恢复 |
| 短信 | HTTP 发送适配器；未配置时真实验证不可用；演练显示未发送 | `SMS_MODE=http`、`SMS_WEBHOOK_URL`、`SMS_WEBHOOK_TOKEN` | 正确、错误、过期、重放、发送失败及限流路径 |
| 地图 | OSRM 原生道路距离、预计驾驶时间与路线形状；用户显式发送坐标，记录方案版本；未配保留示意 | `OSRM_URL`、授权路网服务与经核实 WGS84 坐标 | 本机契约验证通过；真实地区路网、实时路况和现场导航不在本地验收结论内 |
| 库存 | 供应商人工确认；可信档期可做共享容量校验 | 实际库存来源、时间范围、确认凭据 | 同资源不同套餐不超卖、过期与取消处理 |
| 收付款 | 人工凭据登记、独立财务核验、退款与结算记录 | 商户、账户与实际核对岗位 | 核验真实金额、重复凭据、部分退款与对账 |
| 支付网关 | 已实现签名回调、商户下单/查询、批准后原路退款请求/查询、金额核对、幂等入账和异常队列；未配置关闭；不替客户确认付款 | `PAYMENT_GATEWAY_WEBHOOK_SECRET`、`PAYMENT_GATEWAY_MERCHANT_ID`、可选 `PAYMENT_GATEWAY_ID`；上游需按约定协议适配 | 本地签名/重放/金额异常场景已验证；具体商户实网验收、真实退款及商户端适配尚未执行 |
| 合同 | 版本及双方线下签署凭据；独立生效条件 | 正式合同文本与签约岗位 | 双方签署、版本绑定、生效和变更协议 |
| 电子签渠道 | 未开通，使用线下签署凭据 | 签约主体及渠道回执适配 | 实际签约回执、拒签、过期、验签 |
| 报告 | 确定性模板、排队生成、审批及 HTML/PDF 导出 | PDF 需要可运行 Chromium/Edge 与中文字体 | 金额人数准确、失败可重试、撤权拒绝下载、版面核对 |
| AI | 可选 HTTP 网关接收已裁剪 DataBundle；确定性事实保留，表达建议待人工审核；失败继续使用模板 | `AI_GATEWAY_URL`、`AI_API_KEY`、`AI_MODEL` 及实际网关验证 | 先裁剪资料、源记录可追溯、输出校验、失败保留模板路径 |
| 专家服务 | 范围与追加报价版本、客户确认、专家接单、付款条件、多附件交付、修改与验收历史 | 真实服务人员、价格、交期、付款条款与修改约定 | 本地两轮修改与追加报价场景通过；实际服务人员需另行接单与交付 |
| 分享和通知 | 授权分享页与复制素材；业务通知去重队列、订阅/验证、签名回执、退避重试与人工接管 | `NOTIFICATION_GATEWAY_URL/SECRET`，真实短信/邮件/微信接入方 | 本机契约验证通过；真实渠道送达、账号验证待配置后验收；社交账号直接发布未开通 |

## 短信 HTTP 契约

服务端以 POST JSON 发送 `{phone,code,purpose,challenge_id}`，请求使用 `Authorization: Bearer <SMS_WEBHOOK_TOKEN>`，十秒超时。渠道应返回成功的 HTTP 状态表示受理，实际送达仍需通过渠道自身记录核对。失败保持验证不可用，不产生万能验证码。手机号与验证码不应写入渠道普通访问日志。

## 正式业务资料

业务负责人提供经营与签约主体、服务范围、服务时段、投诉入口和应急联系人；资源负责人核验首批供应商及资源；商务与财务核对税费、包含排除、报价有效期、付款和退改；内容负责人提供有授权的图片与案例；报告负责人准备可实际交付的模板及专家人员。未完成部分保持待配置或人工确认，演练数据不转成生产事实。

## 支付网关协议

入口为 `POST /api/integrations/payment-gateway`。该入口使用网关签名鉴权，不依赖浏览器登录或 Cookie。生产先在 `.env.production` 设置至少 32 字符的 `PAYMENT_GATEWAY_WEBHOOK_SECRET` 与商户标识 `PAYMENT_GATEWAY_MERCHANT_ID`，`PAYMENT_GATEWAY_ID` 默认 `configured_gateway`，禁止使用保留值 `manual`。Compose 的 `env_file` 会注入这些配置；未配置返回 503，不接收到账。此协议是本站的网关适配契约，不等同于微信、支付宝或银行原生回调协议，也未宣称这些商户已连通。

网关必须发送 UTF-8 JSON，最多 16 KiB。请求头 `x-sf-timestamp` 为十位 Unix 秒数，距服务端当前时间不超过五分钟。`x-sf-signature` 为以下 HMAC 的十六进制结果，也接受 `sha256=` 前缀：

```js
createHmac('sha256', secret).update(timestamp + '.' + rawUtf8Body).digest('hex')
```

签名覆盖完整原始正文，空格或键顺序的改变需要重新签名。签名/时间窗无效返回 401；每次网络重试应重新生成时间戳与签名，但保持业务 `event_id` 和正文不变。

正文只允许这些字段：

```json
{
  "event_id": "merchant-event-0001",
  "event_type": "payment.succeeded",
  "merchant_id": "configured-merchant",
  "merchant_reference": "external-order-0001",
  "intent_id": "<本站预登记收款目标UUID>",
  "project_id": "<项目UUID>",
  "order_type": "sales_order",
  "order_id": "<关联业务订单UUID>",
  "transaction_id": "channel-transaction-0001",
  "amount_minor": 10000,
  "currency": "CNY",
  "occurred_at": "2026-11-28T10:00:00Z"
}
```

`event_type` 支持 `payment.succeeded` 和 `payment.failed`，失败事件可附 `failure_code`（不含身份或卡号）。`order_type` 支持 `sales_order`、`report_purchase`、`expert_order`，当前只接客户收款，供应商付款仍用独立人工核验。金额必须是正整数分。客户接受的服务/订单金额、主体、币种和未到账额度由本站重新核对，不能依赖回调声明。

运营或财务先用 `payment.gateway.intent.create` 将渠道实际商户订单号与本地业务订单、金额绑定；这一步只登记预期目标并预留核对额度，不向任何支付渠道发起交易。上游在支付时持有这个 `intent_id` 并按上述协议通知。停止本系统目标不会代替渠道取消，取消后收到的回调会进入异常队列。

通过签名但业务不符的事件返回 HTTP 200、`{ack:true,status:"exception"}`，不自动入账；财务在“外部网关收款与异常”查看并凭真实资料处理。同一 `event_id` 和规范化业务字段重复返回原结果，业务字段变化进入冲突队列；同一渠道交易号不能记入不同订单。更正上游业务数据应生成新的事件编号，不能改写原事件。已应用的事件即使再次收到，也不重复发放报告权益。未验签正文、密钥、签名与原始回调正文均不写普通日志。

具体商户适配、密钥安全交付、实网支付/退款、渠道费率和商户端订单取消，需要由真实渠道接入方完成验收。本站不替客户发起无授权扣款或银行划转。027 提供批准后由财务显式提交的原路退款请求，结果按签名资金回执或真实人工凭据确认；完整出站协议与配置见 [API-payment-provider.md](./API-payment-provider.md)。

## 版本及环境登记

每次真实接入记录能力名称、环境、适配器版本、责任人、验证时间、正向证据、异常证据、回退方式及费用归属。正式通知只由有权限人员面向已授权对象发起；后台生成任务不自动扩大收件人或公开范围。


## 本地辅助识别与设备语音

OCR 使用 `tesseract.js` 本地 WASM 和随源码交付的中/英模型，`OCR_MODE=wasm` 为默认。语言包来源与摘要见 `assets/ocr/NOTICE.md`；可改为 `disabled` 停用。只识别登记/资质图片中的主体名称、编号和地址，供应商逐项确认后进入申请草稿，不自动送审。同时支持本机 Poppler 将未加密 PDF（最多3页、10MB）转图后识别；保留来源页，模型不判断真伪。

语音描述按浏览器能力逐项启用。默认只使用本机识别；用户明确选择后才允许浏览器服务处理音频，文字需核对后加入资源草稿。不把未实测的物理设备支持说成普遍可用。设计依据：[Web Speech API 文档](https://developer.mozilla.org/en-US/docs/Web/API/Web_Speech_API/Using_the_Web_Speech_API)。

通知详细协议见 [API-notifications.md](API-notifications.md)，道路查询见 [API-routes.md](API-routes.md)。

本机已安装ClamAV 1.5.5及官方定义库，普通合成文件实扫通过；原件、展示件、缩略图和来源链扫描规则见 [API-resource-offline-pdf-scanning.md](API-resource-offline-pdf-scanning.md)。EICAR实测命令被执行层策略拒绝，相关感染隔离分支仅由受控适配测试证明，未把它记为真实引擎检测通过。
