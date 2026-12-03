# 统一流水、项目分配与到期安排

实现入口：`handleFinanceLedger(action,payload,ctx)`、`readFinanceLedger(db,actor,projectId?)`，均位于 `src/lib/finance-ledger.ts`。统一命令事务由根 dispatcher 提供。新界面 `FinanceLedgerView` 挂载于现有 `FinanceView`，也可从 `/ops/finance` 不选项目进入。整体构建、实际浏览和运行环境见 [本批交付记录](PRODUCT-DELIVERY-2026-12-02.md)；文末保留领域开发阶段的验证说明。

列表实体：`finance_accounts`、`finance_flows`、`finance_allocations`、`finance_schedules`、`finance_imports`、`finance_mappings`、`finance_flow_refunds`、`finance_ledger_targets`（当前授权的订单选择器）。补充 DTO：`finance_ledger_summary`（币种分别合计）。新列表继续使用授权 SQL 后分页。目标支持 `direction`、`q`；目标的 `name` 是项目名，流水的 `title` 为对方、流水号和账户组合，仅供授权查询。

金额均为整数分；支持 CSV 文件文本及从 Excel 粘贴的 TSV，首版不直接解析二进制 xlsx。日期未知保存 null；发生、到账、录入、到期四类时间分开。

| 命令 | 输入 |
|---|---|
| `finance.account.create` | `{name,currency?:'CNY',account_last4?}` |
| `finance.flow.create` | `{account_id,direction:'receivable'|'payable',amount_minor,currency,external_ref?,counterparty_name?,occurred_at?,booked_at?,evidence_ref,note?,possible_duplicate_ack?:boolean}` |
| `finance.flow.annotate` | `{flow_id,expected_revision,counterparty_name?,occurred_at?,booked_at?,account_id?,reason}`；不改已核验金额 |
| `finance.flow.correct` | `{flow_id,expected_revision,amount_minor?,direction?,evidence_ref?,reason}`；仅新录入、未核验且没有草稿分配的流水 |
| `finance.flow.verify` | `{flows:[{id,expected_revision}],note}`；独立财务一次核验并激活有效草稿分配，可只核验未分配来款 |
| `finance.flow.reject` | `{flow_id,expected_revision,reason}`；只处理未核验流水 |
| `finance.allocation.save` | `{flow_id,expected_revision,allocations:[{project_id,purpose,related_id,amount_minor,relationship:'contract_party'|'third_party'|'unknown',note,payout_account_id?}],approve?:boolean}`；正式供应商付款核销必须选择已验证收款账户 |
| `finance.allocation.approve` | `{flow_id,expected_revision}`；财务核销已核验流水的后补分配草稿 |
| `finance.allocation.reverse` | `{allocation_id,expected_revision,reason}`；撤销归属，非退款 |
| `finance.schedule.save` | `{project_id,purpose,related_id,expected_revision,items:[{label,amount_minor,due_at?:'YYYY-MM-DD'}]}`；到期未知不判断逾期 |
| `finance.mapping.save` | `{name,delimiter:'csv'|'tsv',mapping,amount_unit:'major'|'minor'}`；mapping 值是列标题 |
| `finance.import.preview` | `{account_id,text,delimiter,mapping,amount_unit,evidence_ref,default_direction?}` |
| `finance.import.open` | `{import_id}`；仅本组织财务或批次创建者重开未完成预览/已导入结果 |
| `finance.import.commit` | `{import_id,expected_revision,selections:[{row_number,decision:'create'|'link'|'skip',existing_flow_id?,possible_duplicate_ack?}]}` |
| `finance.flow_refund.request` | `{flow_id,expected_revision,amount_minor,reason}`；仅尚未分配余额 |
| `finance.flow_refund.approve` | `{refund_id,expected_revision}` |
| `finance.flow_refund.complete` | `{refund_id,expected_revision,evidence_ref}`；须实际退回凭据 |
| `finance.flow_refund.reject` | `{refund_id,expected_revision,reason}` |
| `finance.ledger.export` | `{kind:'flows'|'allocations'|'schedules',project_id?,date_from?,date_to?}`；返回 CSV，不直接写外部服务 |

`purpose` 复用 `sales_order/purchase_order/report_purchase/expert_order`。映射键支持 `external_ref/counterparty_name/amount/credit/debit/currency/occurred_at/booked_at/note`；金额支持一列正负金额或分别收入/支出两列。日期解析不猜测有歧义的日/月顺序。

迁移 `035_finance_ledger.sql` 为旧 payments 建立一对一来源和分配，未知实际日期保持 null。原 payments 是项目分配兼容投影，订单、采购结算、权益继续只从它计算，不能把流水原额再次相加。原有 payment.record/verify 与网关回执同步建立来源映射；网关交易仍绑定原订单，不能人工跨项目改挂。

新增原始流水仅本方组织的运营录入人和具备 `project.finance` 的财务查看；项目其他岗位继续通过既有 `payments` 授权投影读取本方款项，不获得新原始流水 DTO。原有已分配退款继续走 refunds，未分配退款使用 finance_flow_refunds。待退款占用额度，实际完成才计为退回。撤销分配保留历史，payments.status=reversed 仅表示该项目归属撤销。部分退款后的撤销只释放净额，已退回金额不会重新变成可分配余额。报告付费权益按有效分配净额复核，撤销/部分退款导致不足额时撤回权益。

凭据继续经过素材权限、项目权限、上传完成、撤回源链和扫描门禁。财务可使用当前有权核验项目中客户上传的财务凭据；此兼容不扩大运营跨组织文件权限。账户仅存简称及可选尾号，不把付款对方强制建成客户，也不修改发票抬头。

日常入口 `/ops/finance` 可不选项目：一次上传回单/流水 → 单笔录入或 CSV/Excel TSV 预览 → 按行新建/关联已有/跳过 → 勾选独立核验 → 选择项目账款拆分。金额未知不能入账；归属未知、对方未知、实际日期未知可以先留空。相同账户+流水号返回同一流水，金额/方向冲突拒绝；无可靠流水号的相似项要求人工核对，绝不静默合并。同一批中的相似行也提示。已核验旧流水的日期、账户关联补录由财务处理，录入人员不能借导入路径改写核验后的事实。兼容旧订单付款入口会自动建立来源映射；已录统一流水不能再通过相同流水号重复录订单付款。

导入限 UTF-8 文本、900 KB、500 行；不读取二进制 xlsx。可从 Excel 复制包含表头的区域，也可导出 CSV。支持引号内逗号、换行及双引号；未知日期不填。没有时区的明确年月日按北京时间解释，不猜测 `02/03/26` 或 Excel 数字日期。保存的列映射只保存列名，不保存外部账户凭证。导出最多5000行，超过后要求缩小项目/日期范围；包含表格公式前缀的文本转义为普通文本。

分期安排以当前订单为总额来源，总额必须一致；改期保存新安排、旧行 superseded 保留。核销净额按到期日、分期顺序抵扣；未知到期日不会记逾期。订单金额后续变化时返回 `needs_review`，不自动篡改原分期。

定向验证：`npx tsx --test tests/finance-ledger.test.ts`，2/2 通过（内存数据库、独立临时 DATA_DIR）。覆盖多项目分配、独立核验、超额拒绝、部分退款后撤销重挂与总额守恒、报告权益回收、岗位隔离、原付款映射/旧流水关联防双计、日期未知、跨组织项目财务凭据授权、导入重放/格式错误、分期到期和 CSV 公式转义。本代理未运行整套测试、构建、浏览器或修改 3000 冻结服务；页面构建与浏览器联调交根任务统一执行。没有调用真实资金渠道。
