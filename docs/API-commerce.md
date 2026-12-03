# Commerce and collaboration API

## D-18～D-23 补齐后的操作

以下扩展由 `015_commerce_completion.sql` 提供；已有命令仍适用，新增和改变的门槛如下。

### 报价、合同及销售订单

- 报价行新增 `tax_mode: unknown|included|excluded|not_applicable` 和整数分 `tax_minor`。`excluded` 税额另计入该行/报价总额；`included` 不重复加税；`unknown` 不可接受报价。原已接受历史报价保持原始事实。客户已选定用于报价的方案存在时，新报价必须引用它。
- 修订报价将旧未接受草稿/已发送版标为 superseded；已接受版保留 accepted，并保存 `replaced_by`。读取时未接受且到期版本呈现 expired；`quote.expire {quote_id,expected_revision}` 可记录关闭。
- `cost.export {project_id}` 需 `finance.cost.read`，返回 `{filename,csv}`，仅含当前获授权项目成本，CSV 字段防公式执行。
- `contract.create` 另收 `service_scope/effectiveness_conditions/parent_contract_id?/change_request_id?`。变更协议必须引用有效父合同和本项目已接受新报价；仍分别登记双方签署并确认生效。
- 原合同生效产生一个销售订单，保存 `service_snapshot` 与不可变 `sales_order_versions`。变更协议生效在原订单上保存新的明确协议版本及金额，不重复生成整额应收，也不删除旧协议或付款。已结束订单不能这样覆盖。
- `sales_order.start {order_id,expected_revision}`：有效合同对应执行基线满足采购、预订、报价及接收方认可门槛后进入 fulfilling。
- `sales_order.complete {order_id,expected_revision,evidence_ref}`：履约中，项目任务均已验收/取消、采购均已完成/取消，并提供实际完成凭据后进入 fulfilled。不会自动核销款项。
- `sales_order.cancel {order_id,expected_revision,reason}`：先处理采购及确认资源承诺，取消不会自动退款。有效合同作废前须先明确对应订单取消。

### 预订与部分成功

- `purchase.create` 增 `payment_terms`；付款条件与交付标准独立保存。
- `reservation.create` 增 `hold_id?`，可关联资源模块的可信临时占位。确认消费占位且释放其未使用余量；所有容量检查使用共享库存池事务锁。
- `reservation.confirm` 增 `confirmed_quantity?`，表示本次核对后的**累计实际确认量**，不能减少或超过申请量。不足时状态 partial，保存独立影响；达到申请量才 confirmed。容量计算包含未取消的已确认部分和其他未过期占位。
- 部分预订到期保留已确认数量，不释放已经承诺的容量。`reservation.expire {reservation_id,expected_revision}` 登记超时与影响；读取同时显示截止时间。`reservation.cancel` 对已有确认量必须提供 `confirmation_ref` 取消回执。
- `reservation.issue.resolve {issue_id,expected_revision,change_request_id,replacement_reservation_id?,resolution}`：关联获批准变更，替代预订需已确认足量；取消服务则原预订已取消、新已发布方案移除相应规格。不会自动把失败资源改成成功。
- 新集合 `reservation_issues`：本方影响清单。仍有 open 影响或未解决的 partial/expired/failed 预订时，不得切换执行基线。

### 财务异常、发票和账户

- 新 `commercial_balances` 按订单列出 total_minor、verified_minor、refunded_minor、net_minor、pending_minor、balance_minor；负余额明确保留，不伪装结清。款项上限按实际退款后的净额核对。
- `payment.reject {payment_id,expected_revision,reason}`：独立财务拒绝待核验款项，保留失败原记录并产生 `payment_exceptions`。不能更改成功付款。
- `payment.exception.resolve {exception_id,expected_revision,resolution,evidence_ref}`：实际处理证据齐备才关闭异常；关闭不会标记到账或发起资金转移。
- `refund.process {refund_id,expected_revision}` 记录批准后已交实际渠道处理；`refund.fail {...,reason,evidence_ref}` 保存处理失败；`refund.retry {...,reason}` 重验累计可退金额后重新批准。`refund.complete` 接受 approved/processing，仍须实际退款凭据。
- `settlement.return {settlement_id,expected_revision,reason}` 退回对账资料；供应商财务可重新 `settlement.submit`。退款后可对 paid 结算再次 reconcile，余额不足时恢复待付款。
- `invoice.request {project_id,related_type:sales_order|purchase_order,related_id,invoice_title,tax_identifier?,amount_minor}`：仅内部财务/运营或本方授权客户、供应商财务。累计非拒绝申请不得超过约定金额。
- `invoice.fulfill {invoice_id,expected_revision,evidence_ref,note}` / `invoice.reject {...,note}`：财务处理实际发票资料；不会调用税务开票。新集合 `invoice_requests` 按主体过滤。
- `payout_account.submit {project_id,supplier_org_id,holder_name,bank_name,account_number,evidence_ref}`：仅本方供应商财务提交；完整账号加密保存，不进入读模型或审计文本。
- `payout_account.verify/reject {account_id,expected_revision,note}`：不同的内部财务复核主体及变更来源。通过后旧验证版本保留为 superseded。`payout_accounts` 只返回户名、银行、尾号、受限凭据引用和状态。
- 正式供应商付款登记需 `payout_account_id` 指向当前独立核验版本；旧付款继续保留其历史账户版本。人工转账仍须实际凭据及独立财务核销。
- **渠道边界**：支持人工转账独立核验，以及可配置网关的签名回调、下单、查询和已批准退款请求。具体商户的适配与实网联调尚待真实账号；税务开票、电子签和银行验证仍使用明确的人工证据流程，不伪造渠道回执。

### 本方呈现、需求与变更落地

- `party_view.save {project_id,recipient_user_id,expected_revision?,display_title,display_notes,omitted_item_ids?,contact_user_ids?}` 仅运营；只影响接收人呈现，新发布才固化，不改原方案。联系人必须为当前项目授权成员或运营。
- 另可选 `material_ids[]`，仅本项目已检查、获使用授权的 delivery/photo/resource 文件；不允许财务、合同或身份原件。发布固化 `snapshot.presentation.materials`，受限链接必须带 `/api/v1/assets/{id}?release_id={releaseId}`，每次下载重验 release、接收方、项目时效、文件与派生来源有效性；撤销/替代后停止该发布的新下载。原上传者的独立文件权限不因发布而改变，发布不授予 original 变体权限。
- `party_view.preview {project_id,recipient_user_id,plan_revision_id}` 用实际接收人当前项目及岗位权限调用同一 `readCommerce` 过滤服务，返回 `draft_snapshot` 与 `visible`。预览不代收方确认。
- 发布附带 `differences`（新增、调整、移除和本方报价变化），发布快照保留呈现覆盖与授权联系人名称，不混入私人号码或内部成本。发布撤销后接收方读模型不再提供该版本。
- `release.ack` 在已有回执时必须提交 `expected_ack_revision`（读模型 `release.ack.revision`），避免他方覆盖更新的明确意见。
- `collaboration.create` 增 `target_type:agenda|resource|task|file`、`target_id`；文件与任务定位重验授权。普通信息需求仍无需创建执行变更。
- `collaboration.link {request_id,expected_revision,task_id?,quote_revision_id?,change_request_id?,due_at?}` 可逐项关联多个实际动作。`collaboration.reject {...,reason}` 保留不受理原因。
- `collaboration.resolve` 必须已有负责人，并提供实际 `evidence_ref` 或关联动作；关联任务须验收、报价须接受、变更须 applied，文字“已处理”不能代替这些状态。
- `change.create` 增 `affected_purchase_ids[]/affected_reservation_ids[]`，保存当时执行基线。批准自动产生 `change_actions` 中的方案、必要报价和受影响采购/预订修订待办。
- `change.link {change_request_id,expected_revision,proposed_plan_revision_id,quote_revision_id?,required_release_ids?}` 关联新版本并重置对应修订待办。
- `change.action.resolve {action_id,expected_revision,target_id,resolution}` 验证关联对象确实发生修订且状态满足门槛；仅文字备注无法关闭。
- `change.apply` 还必须带 `expected_project_revision`。检查全部修订待办、新报价、必要方明确认可及采购预订实际状态，并拒绝已变动的原执行基线，然后原子切换。
- `task.create` 增 `reviewer_id`（默认创建运营本人）；`task.reassign {task_id,expected_revision,assignee_id,reviewer_id,due_at?,reason}` 可调整未交付任务分工。执行人与验收人必须分开。
- `task.deliver` 增 `deliverable_type:document|photo|video|material|service_receipt`，逐次追加 `version_no`。只有指定且仍获授权验收人可接受/退回，保留 reviewed_at 与具体意见。

工作台新增集合为 `reservation_issues/payment_exceptions/invoice_requests/payout_accounts/party_views/change_actions/commercial_balances`。所有项目成员查询同时检查 active 与未到期；机构所属关系不代替项目授权。

All mutations: POST /api/v1/commands `{action,payload}`, Idempotency-Key header; all money in integer CNY cents, quantity decimal string (up to 4 places) or number. Read workspace `?project_id=` for one project. Root transaction wraps every command. Update actions require expected_revision from returned record. All names below stable.

## Workspace collections

- `quotes`: `{id,project_id,quote_type,issuer_org_id,recipient_org_id,current_revision_id,revision,version_no,status,title,total_minor,currency,valid_until,plan_revision_id,lines:[{id,label,quantity,unit,unit_price_minor,total_minor,included_items,excluded_items}],accepted_at}`. customer_sales/supplier_purchase/partner_agreement. Quotes visible only to own party, never costs.
- `internal_costs`: only finance.cost.read / write permission. `{id,project_id,label,estimated_minor,actual_minor,revision}`.
- `contracts`: `{id,project_id,title,quote_revision_id,plan_revision_id,status,customer_evidence,provider_evidence,conditions_met,revision}`.
- `sales_orders`: `{id,project_id,contract_id,status,total_minor,currency,revision}`.
- `supplier_requests`: `{id,project_id,supplier_org_id,title,scope,quantity,unit,due_at,status,response,quoted_minor,valid_until,revision}`.
- `purchase_orders`: `{id,project_id,supplier_org_id,request_id,title,scope,quantity,unit,total_minor,currency,status,acceptance_criteria,revision}`.
- `reservations`: `{id,project_id,purchase_order_id,supplier_org_id,sku_id,start_at,end_at,quantity,status,confirmation_ref,expires_at,revision}`.
- `payments`: `{id,project_id,direction,purpose,related_id,payer_org_id,payee_org_id,amount_minor,currency,status,evidence_ref,provider_ref,entered_by,verified_by,revision}`.
- `refunds`: `{id,project_id,payment_id,amount_minor,status,reason,evidence_ref,revision}`.
- `settlements`: `{id,project_id,supplier_org_id,purchase_order_id,total_minor,paid_minor,status,revision}`.
- `releases`: `{id,project_id,plan_revision_id,quote_revision_id,title,message,status,recipient_org_id,recipient_user_id,required_ack,snapshot,revision,ack:{received,decision}|null}`. Snapshot only safe audience-facing fields. Quote reference optional.
- `collaboration_requests`: `{id,project_id,author_org_id,author_id,title,body,status,owner_id,due_at,visibility,change_request_id,revision}`.
- `change_requests`: `{id,project_id,title,reason,impact_budget_minor,impact_schedule,proposed_plan_revision_id,quote_revision_id,status,required_release_ids,revision}`.
- `tasks`: `{id,project_id,title,description,assigned_org_id,assignee_id,due_at,status,acceptance_criteria,revision}`.
- `deliverables`: `{id,project_id,task_id,title,evidence_ref,status,review_note,revision}`.

Arrays default empty. Only domain-authorized rows and columns are returned; financial arrays may be empty. A role label alone does not imply cost access. Fields snake_case.

Supplier permissions are checked against an **active supplier_members row on every command and read**. owner has all supplier capabilities; editor may create/revise/send supplier quotes and answer inquiries (catalog); executor may accept procurement, confirm/cancel reservations, acknowledge execution releases and submit deliverables (execute); finance may submit reconciliation evidence (finance). Editor/executor never receive settlement, payment or refund arrays. Executor also receives no independent quote array or quote amount embedded in a release. Revoked membership has no supplier commerce access, even when the user's org_id still matches. Supplier finance receives its own purchase and quote context for reconciliation but cannot perform execution actions.

## Quotes and contracts

- `quote.create`: `{project_id,quote_type:'customer_sales'|'supplier_purchase'|'partner_agreement',recipient_org_id,plan_revision_id,title,valid_until,lines:[{label,quantity,unit,unit_price_minor,included_items?:string[],excluded_items?:string[]}],currency?:'CNY'}`. ops creates customer/partner; supplier creates own supplier_purchase for request recipient; line quantity positive; valid_until future. Result quote.
- `quote.revise`: `{quote_id,expected_revision,plan_revision_id,title,valid_until,lines,currency?}`. Same issuer; generates fresh draft, immutable accepted historical versions retained.
- `quote.send`: `{quote_id,expected_revision}` issuer sends current draft.
- `quote.accept` / `quote.reject`: `{quote_id,quote_revision_id,expected_revision}` designated recipient, current valid sent revision only.
- `cost.save`: `{project_id,id?,expected_revision?,label,estimated_minor,actual_minor?}` finance.cost.write required.
- `contract.create`: `{project_id,title,quote_revision_id}` ops; accepted customer quote required. Draft uses referenced plan snapshot.
- `contract.review`: `{contract_id,expected_revision}` ops moves draft to signing after review.
- `contract.evidence`: `{contract_id,expected_revision,side:'customer'|'provider',evidence_ref,signed_at?}` customer can attach own side, ops records provider/verified offline evidence; signing state only. Evidence should be actual stored file/receipt reference; demo references explicitly label 演练.
- `contract.activate`: `{contract_id,expected_revision,conditions_met:true}` ops after BOTH evidence entries; creates confirmed sales order separately. Does not mark paid/reserved.
- `contract.void`: `{contract_id,expected_revision,reason}` ops; keeps history.

## Procurement and reservations

- `supplier_request.create`: `{project_id,supplier_org_id,title,scope,quantity,unit,due_at?}` ops.
- `supplier_request.respond`: `{request_id,expected_revision,response:'quoted'|'needs_info'|'unavailable',note,quoted_minor?,valid_until?}` own supplier.
- `purchase.create`: `{project_id,request_id,title,quantity,unit,total_minor,acceptance_criteria,currency?:'CNY'}` ops from valid quoted request; confirmed customer contract required.
- `purchase.approve` / `purchase.send`: `{purchase_order_id,expected_revision}` ops; draft -> approved -> sent.
- `purchase.accept`: `{purchase_order_id,expected_revision}` own supplier; sent -> accepted.
- `purchase.complete`: `{purchase_order_id,expected_revision,evidence_ref}` ops after service verification; records completion evidence.
- `purchase.cancel`: `{purchase_order_id,expected_revision,reason}` ops; records cancellation, does not auto refund.
- `reservation.create`: `{project_id,purchase_order_id,sku_id,start_at,end_at,quantity,expires_at?}` ops; accepted purchase and supplier-owned SKU.
- `reservation.confirm`: `{reservation_id,expected_revision,confirmation_ref}` ops/own supplier; supplier confirmation receipt required; trusted inventory capacity checked under transaction lock, otherwise explicit manual confirmation evidence.
- `reservation.fail` / `reservation.cancel`: `{reservation_id,expected_revision,reason}` ops/own supplier; history retained.

## Finance

- `payment.record`: `{project_id,direction:'receivable'|'payable',purpose:'sales_order'|'purchase_order'|'report_purchase',related_id,amount_minor,currency?:'CNY',evidence_ref,provider_ref}` ops/finance; records pending manual evidence only, parties/amount ceiling derived server-side.
- `payment.verify`: `{payment_id,expected_revision,verification_note}` finance (different user from entered_by); marks verified actual payment after matching evidence; duplicate provider_ref cannot double count.
- `refund.request`: `{payment_id,amount_minor,reason}` client own incoming payment / ops / finance.
- `refund.approve`: `{refund_id,expected_revision}` finance; cumulative approved/processing/succeeded amount <= paid.
- `refund.complete`: `{refund_id,expected_revision,evidence_ref}` finance; approved -> succeeded actual evidence.
- `refund.reject`: `{refund_id,expected_revision,reason}` finance.
- `settlement.create`: `{purchase_order_id}` ops; accepted/completed procurement, stable amount from purchase, existing settlement returned.
- `settlement.submit`: `{settlement_id,expected_revision,evidence_ref}` own supplier.
- `settlement.approve`: `{settlement_id,expected_revision}` finance; submit -> approved after procurement completion.
- `settlement.reconcile`: `{settlement_id,expected_revision}` finance; derives confirmed payable payments, sets paid only if full amount matched. Does not fabricate transfer.

## Releases, change, tasks

- `release.publish`: `{project_id,plan_revision_id,quote_revision_id?,recipient_org_id?,recipient_user_id?,title,message,required_ack?:true}` ops. At least one recipient; registered project party only, quote must belong to same recipient. Immutable safe snapshot; only publish, no execution pointer switch.
- `release.ack`: `{release_id,expected_revision,received?:true,decision?:'agree'|'request_changes'|'reject',note?}` recipient; cannot carry acknowledgement from superseded version.
- `release.revoke`: `{release_id,expected_revision,reason}` ops.
- `collaboration.create`: `{project_id,title,body,due_at?,visibility?:'party'|'project'}` authorized project member; party default. Pure requests do not change plans.
- `collaboration.assign`: `{request_id,expected_revision,owner_id}` ops; owner must active project member/ops.
- `collaboration.resolve`: `{request_id,expected_revision,resolution,change_request_id?}` ops; linked change must applied, substantive resolution required.
- `change.create`: `{project_id,title,reason,impact_budget_minor?:0,impact_schedule?:'',proposed_plan_revision_id?,quote_revision_id?,required_release_ids?:[]}` ops/client/supplier project member.
- `change.approve` / `change.reject`: `{change_request_id,expected_revision,reason?}` ops. Approval only, not application.
- `change.apply`: `{change_request_id,expected_revision}` ops; requires explicitly approved released plan, all necessary audience agreement, valid accepted customer quote when cost changes, procurement/reservation checks; pointer switch atomic.
- `task.create`: `{project_id,title,description?,assigned_org_id?,assignee_id?,due_at?,acceptance_criteria}` ops.
- `task.start`: `{task_id,expected_revision}` assigned party/ops.
- `task.deliver`: `{task_id,expected_revision,title,evidence_ref}` assigned party; creates delivered artifact and changes task to delivered.
- `task.accept` / `task.reject`: `{task_id,expected_revision,review_note}` ops or customer approver; supplier cannot self accept. Acceptance updates latest deliverable; rejection task -> in_progress.

Unknown commands in owned namespaces return 400. Prefixes: quote,cost,contract,supplier_request,purchase,reservation,payment,refund,settlement,release,collaboration,change,task.

### 专家服务收款与受限项目

付款新增 `purpose=expert_order`，关联 D33 工单；金额与收款主体从已被客户接受的范围总额和项目客户主体派生。追加报价未被客户接受之前不增加应收、不登记追加款。核验仍需独立财务，退款计入专家服务的净收款判断。财务界面可选择已接受的专家工单，预付开工和账期核验见 [API-expert.md](./API-expert.md)。未指定项目的商务汇总遵守 restricted 项目的成员、负责人、创建人或显式权限边界。

### 可配置支付网关（024）

`commerce.ts` 导出 `handlePaymentGatewayWebhook(db,rawBody,{timestamp,signature},now?)`，根以事务包装接入 `POST /api/integrations/payment-gateway`，传入原始 UTF-8 文本及 `x-sf-timestamp` / `x-sf-signature`。最多 16 KiB，HMAC-SHA256 签名覆盖时间戳、点及原始正文，五分钟时间窗。完整字段及启用配置见 [INTEGRATIONS.md](./INTEGRATIONS.md)。签名不通过为 401、未配置为 503；签名有效但业务异常返回 `{ack:true,event_id,status:'exception'}` 并持久化异常，根返回 200，避免无限重复投递。

命令（运营/具 project.finance 的财务）：

- `payment.gateway.intent.create {project_id,purpose,related_id,expected_order_revision,amount_minor,merchant_reference,expires_in_minutes?}`：purpose 为 sales_order/report_purchase/expert_order，预登记外部商户订单，返回完整目标含 id。默认 60 分钟，范围 5—1440；金额与人工待核验款合并检查。只建立核对目标，不发起支付、也不创建外部订单。
- `payment.gateway.intent.cancel {id,expected_revision,reason}`：停止本地待收款目标，不替代外部商户取消；后续回调进入异常队列。
- `payment.gateway.exception.resolve {id,expected_revision,evidence_ref,note}`：仅授权财务，使用真实已上传 finance 资料记录核对结果；note 至少 10 字。此操作不自动改金额或将异常记为到账。

新增读取：`payment_gateway {enabled,provider,merchant_id}`（不返回密钥）、`gateway_intents`、`gateway_events`、`gateway_exceptions`。只有运营和授权财务可读，项目数据沿已裁剪项目 ID；未知目标异常仅授权财务可读。事件、目标、异常是独立记录，已入账交易存在原 payments 中，provider 为配置网关标识而非 manual。

重复 event_id 的规范化业务字段返回原结果；同号业务字段变化保留冲突；渠道 transaction_id 仅允许一次入账。币种/金额/主体/业务目标/有效期发生不符时不自动记款。部分到账累计达到报告订单金额后发放一次权益，专家预付条件也读取这些已核验净收款。退款仍须关联原付款并经过批准；027 可由授权财务显式提交渠道申请，资金结果按已核验回执或真实人工凭据确认。

### 主动商户请求（027）

完整命令、签名协议、worker/reader/UI接线、恢复规则及本地HTTP测试见 [API-payment-provider.md](./API-payment-provider.md)。`payment.gateway.order.submit/query`、`payment.gateway.refund.submit/query`、`payment.gateway.operation.retry` 已接原命令处理器；worker 调用 `processPaymentProvider(db,limit)`。新列表 `provider_orders/provider_operations/provider_attempts` 使用统一分页；客户仅见本方支付链接，内部请求记录按岗位和项目权限裁剪。
