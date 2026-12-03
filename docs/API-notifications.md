# 业务通知队列与渠道协议

本站的业务通知与登录验证码分别配置。`NOTIFICATION_GATEWAY_URL` 指向组织自有通知网关，`NOTIFICATION_GATEWAY_SECRET` 至少 32 字符；支持 HTTPS，隔离演练仅额外允许本机 HTTP。未配置时不发送外部消息，队列保留人工跟进状态。微信和邮箱须由接入网关完成真实验证与原生服务适配；本协议不等同于微信原生接口。

账户设置可分别开启短信、邮箱和微信。短信使用当前账号已验证的手机号；邮箱和微信须通过绑定回执验证。接收偏好不会替代“活动通知”用途授权。发送前重新检查当前账户、成员、报名、材料授权、用途授权和渠道订阅。供应商到期提醒按当前供应商岗位发送，投诉与改进逾期提醒仅向当前有权查看项目的负责人发送。仅发送通用提醒，姓名、活动正文、合同、联系方式和附件不会放进通知正文。手机号仅在实际请求短信时解密。

## 站内接口与命令

- `GET /api/v1/notifications?cursor=…`：本人偏好、绑定状态与 20 条送达历史；游标翻页。
- `notification.preference.save`：`{channel,enabled,expected_revision}`，首次 revision 为 0。
- `notification.binding.request`：`{channel:"email",email}` 或 `{channel:"wechat"}`；由用户本人申请，30 分钟有效。
- `notification.binding.revoke`：`{id}`；只操作本人绑定。
- `notification.retry`：`{id,expected_revision}`；只重试本人的失败/人工跟进通知，保留原通知编号。
- 发布活动内容时可额外选择 `notify_subscribers:true`；`manual_notification` 保留原人工待办含义。

后台任务准备去重队列并发送。迁移前的人工事件不会追溯自动群发。队列以事件、接收账号和渠道去重，自动重试最多 5 次，间隔递增；中断任务使用原编号恢复。关闭渠道或撤权会取消尚未发送的提醒。渠道受理超过 24 小时没有回执转入人工核对。

## 出站请求

所有请求是 POST JSON。请求头包含 `Idempotency-Key`、`x-sf-timestamp`（Unix 秒）、`x-sf-signature`。签名算法为 HMAC-SHA256，输入为 `timestamp + '.' + 原始UTF-8正文`，输出十六进制。网关必须持久按原编号去重；连接超时不能据此推断未发送。首次发出前固化接收目标的带密钥摘要和发送时间；重试时原手机号、已验证绑定或网关地址变化则停止原请求，不能沿用同一编号向新目标重发。没有实际发起记录的通知不能被回执标为送达。

`<URL>/bindings` 接收 `{binding_id,user_ref,channel,email?,expires_at}`。返回 `{binding_id,verification_url?}`，验证链接只能属于配置网关同源。受理不表示已绑定；用户完成渠道验证后，网关必须发送以下验证回执。邮箱在本站加密暂存，验证完成、撤回或过期时删除暂存值。

`<URL>/messages` 接收 `{notification_id,recipient_ref,channel,destination,template,message}`。短信 destination 为 `{phone}`；已验证邮箱/微信为 `{binding_id,provider_ref}`。网关返回 `{notification_id,provider_message_id,status:"accepted"}`。HTTP 成功和 accepted 只代表受理。

## 签名回执

`POST /api/integrations/notifications`，最大 16 KiB，使用相同签名规则和独立事件编号，时间窗 5 分钟。重试回执应重签时间戳，保持事件编号及正文不变。

验证完成：`{event_id,event_type:"binding.verified",binding_id,user_ref,channel,provider_ref}`。本站检查绑定对象、用户、渠道、有效期及撤回状态；只有运行中或等待验证的申请可以被验证。

送达结果：`{event_id,event_type:"message.receipt",notification_id,provider_message_id,status:"delivered"|"failed",occurred_at}`。相同事件原文重放返回原结果，改正文返回 409；回执对象、渠道消息编号与合理发生时间必须吻合。已送达不能被迟到的失败回执覆盖。

送达回执不会修改活动参与者的“我已收到”，也不会产生变更同意、合同签字、购买或付款事实。本地契约验证使用仅监听回环地址的测试网关，未发送真实短信或邮件。
