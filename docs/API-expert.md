# 专家服务 D33

处理器 `handleExpertCompletion(action,payload,ctx)`、读取器 `readExpertCompletion(db,actor,projectId?)`。命令由根事务与幂等键包装。金额用整数分，`id` 为工单 ID，所有工单修改必传 `expected_revision`；日期为带时区 ISO 时间。

- `expert.create {project_id,title,brief,customer_user_id?}`：客户或运营提交需求，尚无接单或排期承诺。客户默认自己确认；运营默认项目创建人，可显式选已获项目授权的客户确认人。
- `expert.scope {id,expected_revision,expert_id,deliverables,formats[],due_at,revision_allowance,quoted_minor,acceptance_criteria,confidentiality_scope,extra_scope_rules,payment_policy,payment_terms,authorized_asset_ids[]}`：运营形成初始范围新版本，专家必须已获项目授权；不会复活撤销成员。格式仅 pdf/docx/pptx/xlsx/html/txt；付款策略 prepaid/credit/free，免费限总价 0。
- `expert.scope.addon`：与 scope 相同，`quoted_minor` 为追加价、`revision_allowance` 为追加轮次，`deliverables`、期限、格式等为追加后的完整约定；历史范围保留，客户拒绝追加不修改原约定。追加由当前专家承接；专家更换应另建服务工单并明确授权和交接，不能自动替换既有责任方。
- `expert.assignment.accept {id,expected_revision,scope_version_id,note}`：被分派专家显式确认范围与排期。
- `expert.accept / expert.scope.reject {id,expected_revision,scope_version_id,note}`：需求提交人接受或拒绝指定待确认版本。接受追加前不产生新增应收或扣款。
- `expert.payment.review {id,expected_revision,scope_version_id,evidence_ref,note}`：具 project.finance 的财务独立核验账期证据，证据必须是本项目已完成上传的实际 finance/contract 文件；不接受文本勾选。报价制定者不能复核自己的账期。
- `expert.start {id,expected_revision,note}`：运营检查客户已接受范围、专家已明确接单、当前范围的付款条件。预付按 purpose=expert_order 已独立核验收款减已完成退款计算；账期按独立证据审核；总价 0 仅使用 free。追加范围也必须再次满足条件才可制作新版本。
- `expert.deliver {id,expected_revision,scope_version_id,files:[{asset_id,format}],notes}`：当前专家递交不可变多附件版本，最多 20 个附件，需覆盖范围内全部约定格式。文件必须真实上传、通过检查、用途 expert_deliverable/delivery 且属于同项目；格式与文件扩展名一致。兼容单文件 `{asset_id,format}`，但仍检查全部约定格式。附件列表在验收后锁定。
- `expert.review {id,expected_revision,delivery_version_id,decision,note,omissions?,responsible_party?}`：提交需求的客户针对最新且同范围交付验收；decision accept/request_changes。请求修改必填遗漏项与责任方；超出轮次必须先接受追加范围，不能自动增加收费。
- `expert.close {id,expected_revision}`：运营仅对当前范围最新已验收版本结项。
- `expert.material.request {id,expected_revision,kind,title,body}`：当前专家请求 missing_material/client_confirmation。`expert.fact_change` 使用同样 title/body，通过变更单提出事实变化，禁止直接修改执行基线。
- `expert.material.respond {request_id,expected_revision,response_text,asset_id?}`：客户/运营补充资料；`expert.material.confirm {request_id,expected_revision}` 为已分派专家确认补充内容。

读取集合：`expertOrders`（含 customer_user_id、当前/待确认范围指针、latest_delivery_id、payment_summary，不返回遗留人工付款勾选）、`expertScopes`、`expertAssignments`（每一范围的专家接单依据）、`expertDeliveries`（每版内含 files 数组）、`expertMaterialRequests`、`expertPaymentReviews`。专家不会收到财务核验凭据及核验明细。跨项目、撤销/过期成员、未分派专家均不可读，未指定项目的汇总也逐项核对受限项目权限。所有文件保留私有权限，下载需要 `/api/v1/assets/{asset_id}?expert_order_id={order_id}`；`expertAssetAccess` 校验工单、显式授权资料、交付附件、根素材与祖先撤回。`variant=original` 不扩大原始上传者权限。

界面入口为 `ExpertServicesView({workspace,project,user,command})`。版式报告入口由根接入；人工专家服务不冒充自动写稿、自动支付或真实第三方接单。历史遗留无范围版本的未结项工单需重新明确范围，旧附件仍显示为遗留交付，不伪造历史验收版本。
