# 商户主动请求适配（027）

这是本站自有网关协议的真实 HTTP 客户端，覆盖商户下单、原订单查询、已批准的原路退款申请与退款查询。未配置时关闭。它不是微信、支付宝或银行的原生 API；真实商户需提供符合协议的网关，并另行完成实网验收。本次只使用本机 HTTP 模拟网关，没有访问真实资金渠道。

## 接线

- 根 worker 每轮调用 `processPaymentProvider(db:Database,limit=1)`，定义于 `src/lib/commerce-provider.ts`。命令只入持久队列；worker 在事务外发 HTTP，再在新事务内应用签名回执。
- 现有 `handlePaymentGatewayAction` 已委派新命令；根命令路由无需增加分支。
- 现有 `/api/integrations/payment-gateway` 原始正文回调入口已支持 `refund.succeeded` / `refund.failed`，签名规则与 024 相同，无需新的公开路由。
- `readPaymentProvider(db,actor,已授权projectIds)` 返回 `provider_orders`、`provider_operations`、`provider_attempts`、`payment_provider.enabled`，三个列表直接使用 `listQuery`。内部队列仅运营和授权财务可读；客户只有本方收款目标和经过域名校验的支付链接。
- `PaymentProviderView` 位于 `src/components/commerce-provider-view.tsx`，复用财务页入口。

## 配置

保留 024 的 `PAYMENT_GATEWAY_ID`、`PAYMENT_GATEWAY_MERCHANT_ID`、`PAYMENT_GATEWAY_WEBHOOK_SECRET`，新增：

| 变量 | 用途 |
|---|---|
| `PAYMENT_GATEWAY_API_URL` | 网关服务根 URL；正式环境必须 HTTPS；开发模式仅允许环回地址 HTTP，不能用任意明文远端 |
| `PAYMENT_GATEWAY_API_SECRET` | 至少 32 字符的出站请求签名密钥，与回调/响应密钥分开 |
| `PAYMENT_GATEWAY_CHECKOUT_HOSTS` | 可向客户展示的支付地址域名，逗号分隔；缺省为 API 域名。禁止 URL 用户名密码与未授权域名 |
| `PAYMENT_GATEWAY_TIMEOUT_MS` | 100—15000 毫秒，缺省 10000；超时只视为结果未知，不视为交易失败 |

HTTP 禁止自动跳转，响应上限 16 KiB。正式容器从 `.env.production` 注入；没有商户配置时不会发送网络请求。

## 命令

以下命令均保留根命令幂等键与乐观版本。

- `payment.gateway.order.submit {intent_id,expected_revision,note}`：运营或授权财务明确提交已登记目标。后台创建商户订单，可取得待支付地址；此动作不代替客户支付。
- `payment.gateway.order.query {intent_id,expected_revision,note}`：查询既有商户目标；仅查询建立的任务没有下单授权，即使查无订单也不会自动创建。
- `payment.gateway.refund.submit {refund_id,expected_revision,note}`：仅具 `project.finance` 的财务；原付款必须来自当前网关并已核验，退款已批准且未超过剩余额度。提交后本地为 processing，尚未宣称资金退还。
- `payment.gateway.refund.query {refund_id,expected_revision,note}`：授权财务查询原退款。
- `payment.gateway.operation.retry {operation_id,expected_revision,note}`：重试前先查原编号。订单提交人权限撤销后不能发出新的下单；已经发出的请求仍可由后台查询核对真实资金结果。

`note` 至少 5 字。退款审批、渠道提交、真实退款完成是不同步骤；结果不明时阻止手工标记失败来释放额度后再退一次。真实人工退款凭据仍可完成原记录，后续回调只核对同一退款事实。

## 出站请求

所有请求为 `POST`，使用 UTF-8 JSON：

| 路径 | operation |
|---|---|
| `/orders` | `order.create` |
| `/orders/query` | `order.query` |
| `/refunds` | `refund.create` |
| `/refunds/query` | `refund.query` |

头包含 `Content-Type: application/json`、`Idempotency-Key`、`x-sf-timestamp`、`x-sf-signature`。签名为 `HMAC-SHA256(PAYMENT_GATEWAY_API_SECRET, timestamp + '.' + 原始正文)`。时间戳是十位 Unix 秒数；渠道也应实施五分钟时间窗与恒定时间签名比较。

正文包含固定业务快照，以及本次请求关联信息：

```json
{
  "intent_id": "<收款目标UUID>",
  "project_id": "<项目UUID>",
  "order_type": "sales_order",
  "order_id": "<业务订单UUID>",
  "merchant_reference": "merchant-order-0001",
  "amount_minor": 10000,
  "currency": "CNY",
  "expires_at": "2026-12-01T10:00:00.000Z",
  "operation": "order.create",
  "request_id": "<持久队列任务UUID>",
  "request_nonce": "<此次尝试UUID>",
  "idempotency_key": "sf:order:<收款目标UUID>",
  "lookup_idempotency_key": "sf:order:<收款目标UUID>",
  "merchant_id": "configured-merchant"
}
```

退款请求另含 `refund_id`、`payment_id` 和原付款 `transaction_id`，金额为本次已批准退款金额。创建订单和退款的幂等键分别固定为 `sf:order:{intent_id}`、`sf:refund:{refund_id}`；网络重试不得换键创建第二笔交易。查询使用不同请求键，但 `lookup_idempotency_key` 始终指向原创建键。

渠道必须针对创建幂等键保证最多一次业务执行，相同键携带不同金额或目标须拒绝。查询必须能按该键查到真实受理结果，`not_found` 只能表示原键确实尚未受理。只有已经取得提交授权的任务收到签名 `not_found` 后，才会沿用原键提交；纯查询任务不会自动新增订单或退款。

## 签名响应

HTTP 2xx 响应必须带同样时间戳/签名头，签名密钥使用 `PAYMENT_GATEWAY_WEBHOOK_SECRET`。本站校验完整原文签名，核对下列关联字段，之后才处理业务事实：

```json
{
  "merchant_id": "configured-merchant",
  "request_id": "<本次请求的request_id>",
  "request_nonce": "<本次请求的request_nonce>",
  "idempotency_key": "<本次请求的idempotency_key>",
  "operation": "order.create",
  "target_id": "<intent_id；退款则refund_id>",
  "amount_minor": 10000,
  "currency": "CNY",
  "state": "pending",
  "provider_order_id": "channel-order-0001",
  "checkout_url": "https://configured-checkout-host/pay/example"
}
```

`state` 为 pending/succeeded/failed/not_found；可附 `error_code`。pending 仅更新渠道处理状态和经过校验的支付地址，不改变已收款或已退款金额。`succeeded` 必须附 `event`，内含 024 的 payment.succeeded 事件或下面的退款事件。签名正确但缺少资金事件、事件目标不符时标记 blocked、清除租约并保留待核原因，不继续假定成功。

退款事件沿用付款事件的商户、订单、原交易、金额、币种和 occurred_at 字段，另需：

```json
{
  "event_type": "refund.succeeded",
  "refund_id": "<已批准退款UUID>",
  "payment_id": "<原付款UUID>",
  "provider_refund_id": "channel-refund-0001"
}
```

以上是附加字段示意，完整事件还需 event_id、merchant_id、merchant_reference、intent_id、project_id、order_type、order_id、transaction_id、amount_minor、currency、occurred_at。失败事件为 refund.failed，可带 failure_code。退款必须对应原已核验付款、正确主体、金额与批准状态；相同退款流水不能用于另一退款，同一退款出现第二笔退款流水进入异常队列。

签名始终覆盖实际传输原文。查询响应中的嵌套事件与后到达的直接 webhook 按规范化业务字段指纹去重；正文排版不同不产生第二笔资金记录，同事件编号的业务字段改变仍进入冲突队列。

## 恢复和验证

后台租约两分钟。进程中断或响应超时后先查询原编号，操作和尝试记录保留；密钥和完整请求/响应正文不进入普通日志。请求快照固定，不能在重试时换金额或目标。无资金事实的 pending 不完成退款，已验证失败不伪造成到账。确定的渠道拒绝保留失败，重试只核对原编号；网关未恢复受理时不会绕过失败另建资金指令。

本地验证：`node --import tsx --test tests/commerce-provider.test.ts`，1 个集中场景通过，约 2.41 秒。HTTP 模拟网关实际校验请求签名并返回签名响应，覆盖 pending 不入账、签名合法但金额不符、成功响应缺资金事件、查询后 webhook 去重、退款已受理后连接中断、复用原键只申请一次、超额退款拒绝及提交者停用后阻止新网络请求。该测试没有调用任何真实资金服务。
