# 资源与参与者补齐接口（016 / 022）

本页补充 `API-resources.md` 和 `API-activity-delivery.md`。命令沿用统一 command endpoint、幂等键与外层事务；更新命令中的 `expected_revision` 始终指所列对象的当前版本。下列字段不替代已存在接口。

## 供应商与类别

| action | payload | 权限 / 行为 |
|---|---|---|
| `supplier.progress.save` | `supplier_id, step:1..6, resource_id?` | 本方 catalog；按账户保存继续位置，不确认业务事实 |
| `supplier.contacts.save` | `supplier_id, expected_revision, primary_contact_id, backup_contact_id:null/uuid` | 本方 manage；联系人须为本方有效成员、账户已验证；重置主体确认 |
| `supplier.invite.preview` | `token` | 仅已验证目标账户返回安全邀请概要；不消费令牌 |
| `supplier.invite.resend` | `id` | 运营撤销旧令牌并创建新令牌；只回传一次新路径，渠道为 manual |
| `supplier.join.request` | `registration_identifier, message` | 已验证账户提交核实申请；结果不泄露匹配主体的历史资料 |
| `supplier.join.review` | `id, expected_revision, decision:approved/rejected, role:editor/executor/finance, response` | 运营核实后授予既有主体岗位，不以同名自动合并 |
| `resource.category.preview` | `id, category` | 本方 catalog；返回新必填/照片槽位、缺项与旧字段 |
| `resource.copy` | `id, name?` | 本方 catalog；只复制普通事实到待核对新草稿，不复制价格、照片授权、占位 |

`resourceCategories` 为内置类别与 CMS 当前审核发布版本的覆盖结果。新增 CMS 类别只在数据库建立外键占位；撤回/到期后不会继续从该占位读出。`form_schema` 支持 text/number/textarea/select、required、options、min/max，以及类别专用的 `visible_when` / `required_when`。条件结构为 `{field,operator:"eq"|"includes",value:string|number}`，只引用同表单已定义字段；数字仅允许与数字相等，枚举相等值须为现有选项，拒绝自引用、循环依赖及额外脚本参数。需求附加表单继续使用原 schema，不接收类别条件。前后端共用 `resources-field-rules.ts`；字段隐藏时保留旧值并标记 not_applicable，隐藏值不驱动其他条件、不触发必填；显示时 required 或 required_when 成立即为送审必填，草稿仍可暂缺。新/编辑草稿经服务端类型校验，数值未知存 null，并写入 `attributes.field_confirmation_state`；用户确认资源时，将已填写字段改为 confirmed。草稿保存会重新置为 unconfirmed，不允许客户端自报确认。

资源版本保留 `schema_version`。公开资源 DTO 新增 `published_revision_id`，供方案绑定可追溯的公开版本；不含采购价与内部审核资料。旧类别字段留在历史草稿/版本中，切换类别须明确确认。

## 照片、规格、价格与档期

| action | payload / 扩展 | 约束 |
|---|---|---|
| `resource.media.attach` | 既有字段；新增 `expected_revision?`, `material_kind:real/sample/render/example`, `sku_id?` | 仅本方资料编辑，已完成上传、ready、有权使用的非项目资源照片；资格槽位只供 review |
| `resource.photo.transform` | `media_id, expected_revision, rotation:0/90/180/270, crop?:{left,top,width,height}` | crop 为 0..1 比例，先旋转再裁剪；最少保留 32×32；新文件/缩略图，保留原件及来源链 |
| `resource.photo.replace` | `media_id, asset_id, expected_revision, material_kind?` | 新附件须重新校验权限及来源；旧关联标记 replaced，已发布快照不回写 |
| `resource.photo.move` | `media_id, expected_revision, slot, sku_id?:uuid/null` | 只能移到本类别槽位；资格证明不可移入展示槽位；原位置与新位置审计记录 |
| `resource.photo.unavailable` | `resource_id, slot, reason, expected_revision` | 记录补拍困难，不豁免必要证据 |
| `resource.sku.save` | 新增 `duration_minutes?, lead_hours?, cancellation_rule?` | 同一资源规格共用库存池；已批准版本的新规格进入待复核草稿 |
| `resource.price.save` | `conditions.tax_mode`, `transport_mode`, `tiers:[{from_quantity,amount_minor}]`, `included_items`, `excluded_items`, `cancellation_rule`, `note` | 金额用最小货币单位整数；阶梯最多 30 档、数量唯一且不少于最低起订量；无价格为 needs_inquiry |
| `resource.availability.save` | 新增 `kind:available/blocked`, `valid_until?` | 供应商只申报；运营须记录核验来源才能 trusted；blocked 容量为零 |
| `resource.availability.retire` | `id, expected_revision, reason` | 本方 execute；保留原声明历史，状态 superseded |

照片读模型含 material_kind、sku_id、source_asset_id、transform、duplicate_warning、source_active。同一原件的裁剪或重复上传不能填满多个必要角度。清晰度/分辨率提示是辅助提醒，不证明真实性与权利。全部下载经统一 `assertAssetAvailable` 检查源文件撤回和上传完成状态。

`canReadResourceAsset(db,actor,asset)` 只授予本方有效 owner/editor 读取已关联资源附件的权限，不扩展到整个组织文件。`canReadDeliveredAsset` 另管参与者活动资料，二者用途隔离。

## 共享库存占位

`resource.hold.create` 输入 `{resource_id,project_id,start_at,end_at,quantity,ttl_minutes?:1..30,source}`；默认保留 15 分钟。须有覆盖完整服务时段的可信档期，禁售优先，锁定库存池后计算实际已确认量与未过期占位。`resource.hold.release` 输入 `{id,expected_revision,reason}`。

`resourceHolds[]` 是授权项目范围内的占位记录，状态 active/consumed/released/expired；含 quantity、起止时刻、expires_at、end_reason、revision。运营也受 restricted 项目边界约束。读取不将占位称为已预订。

商务模块共享：

```ts
inventoryHoldUsage(db,poolId,startAt,endAt,excludeHoldId?): Promise<number>
assertInventoryHold(db,actor,{
  hold_id,pool_id,project_id,start_at,end_at,quantity
}): Promise<void>
expireResourceHolds(db:Sql): Promise<unknown>
```

商务确认在同一池事务内消费对应占位，剩余占位释放。占用统计计入 `confirmed/partial/expired` 记录的 `confirmed_quantity`，部分确认到期不会释放已经确认的数量。到期只改变占位状态并记录证据，不取消历史订单。

## 维护、审核与导入

`resource.review` 在原 decision/notes 之外可接收 `field_reviews: Record<field,{state:'passed'|'needs_clarification'|'replace'|'not_applicable',note:string}>`。需说明/替换必须给原因，存在这些项不能 approved。结果合并为可读的字段审核意见，旧 notes 接口仍可用。界面展示已发布与草稿字段差异。

暂停资源或供应商时创建 `resourceMaintenanceTasks`。`details.cause` 为 resource_paused/supplier_paused，`pause_reason` 保存原因，`affected_project_ids` 为有效预订/待确认项目；读取按项目权限过滤。库存、订单和历史附件不会被自动取消或替换。完成影响核对记录实际处置说明，不代表自动恢复上架。

`resource_category.structured_data.review_interval_days` 为 1～3650 天整数，默认 90。CMS 草稿和待审版本不影响线上；已审核发布且有效的版本才用于 `resource.confirm` / `resource.reconfirm`。下一复核时间以本次确认时刻加有效周期计算，审计记录周期与 CMS 修订 ID；发布配置本身不重写已有 next_review_at，也不改变证明/价格各自有效期。

原 `maintainResources(db:Database)` 同时处理定期复核、材料/价格到期、失败重试和占位过期。通知状态 pending/running/manual_required/failed；手工提醒没有伪造送达。原导入预览/逐字段选择/幂等提交/未被后续修改草稿回滚接口保持兼容。分类 CSV 模板和逐行错误/冲突清单在前端由当前授权类别生成；`#` 开头的说明、单位、条件和示例行不导入。列名 `中文标签|attributes.field` 能映射分类字段，预览仍由服务端校验。

## 本地材料识别

迁移 `022_supplier_recognition.sql` 保存任务及来源/确认记录，原始 OCR 全文不存入任务，不发给远程模型。从已检查的私密、非项目 identity 图片或 PDF 提取 legal_name / registration_identifier / registered_region。PDF 最多 3 页、10 MB、不可加密，需人工复核（启用病毒扫描时还要求 clean），由本机 Poppler 转图；无候选不伪造字段。服务资格材料没有适用标签时返回 no_text，允许手填。

| action | payload |
|---|---|
| `supplier.recognition.request` | `{supplier_id,asset_id,document_type?:'business_registration'|'service_qualification'}` |
| `supplier.recognition.status` | `{id}` |
| `supplier.recognition.retry` / `.cancel` | `{id,expected_revision}` |
| `supplier.recognition.confirm` | `{id,expected_revision,expected_application_revision,fields:[{field,value,confirmed:true}]}` |

request/retry 为本方 catalog 并验证原件访问。confirm 仅本方 manage 岗的供应商本人；运营即使有敏感材料审核权也不能代为确认建议。每项保留建议值、确认值、原件 ID/hash、确认人和写入的主体草稿版本；之后仍需整体确认和独立审核。

`supplierRecognitionJobs[]` 字段：id、supplier_id、asset_id、document_type、status、engine、candidates、confirmations、confirmed_at、applied_application_revision、last_error、attempts、revision、created_at、updated_at、can_confirm。候选为 `{field,label,value,source_excerpt,source_page,confirmation_state:'unconfirmed',confidence,alternatives?}`；置信度不是认证结论。状态为 queued/running/needs_confirmation/no_text/applied/failed/disabled/cancelled。源文件不可读或已撤回时不投影候选。

`supplierRecognitionCapability={mode,available,reason,pdf:{available,reason,max_bytes,max_pages}}`；`processSupplierRecognition(db:Database,limit=3)` 接 worker。`canReadSupplierRecognitionAsset(db,actor,asset)` 可供统一附件授权调用：仅与任务绑定的受限原件，供应商 owner 或有 asset.sensitive.review 的运营，无项目、健康、银行资料扩权。

配置：`OCR_MODE=wasm`（默认）、`OCR_LANG_PATH=assets/ocr`、`OCR_LANGUAGES=chi_sim+eng`。WASM 预先检查本机 gzip 语言包，禁止远端语言包 URL；在本机隔离 Node 子进程运行，初始化及单页识别合计最多 45 秒，PDF 总时限 90 秒；进程结束/超时后清理私有临时原件和图片。可选 `OCR_MODE=tesseract` 和 `OCR_BINARY` 以无 shell 的本地进程执行。disabled 或缺引擎/语言包时明确不可用。已提供中英文模型并完成一次合成材料本地实际识别；生产材料未外传。

## 参与、匿名反馈与投诉

| action | payload / 行为 |
|---|---|
| `participation.preferences.save` | `id,expected_revision,preferences:{meal_preference?,transport_preference?,pickup_note?,service_note?}`；仅本人/授权代登记 |
| `participation.checkin` | 兼容原 id/code/manual_reason，新增 `operation_id`；操作 ID 与用户及参与人绑定，重复同步不增加出席人数 |
| `participation.billing.confirm` | `project_id,quote_revision_id,line_ids`；运营或获财务授权账号，采用本项目已接受客户报价的整数按人计价行，单独保存计费口径 |
| `participation.cancellation.review` | `id,expected_revision,resolution,change_request_id?`；运营处理取消报名后产生的已采购费用核对事项 |
| `feedback.improvement.create` | `feedback_id,title,owner_id,due_at`；真实项目组织者创建，不附匿名身份 |
| `feedback.improvement.update` | `id,expected_revision,status:open/in_progress/done,result`；负责人或组织者，保留结果 |
| `feedback.export` | `project_id,format:json/csv`；明确匿名安全投影，CSV 防公式注入 |
| `feedback.identity.inspect` | `id,reason`（20..2000 字）；仅 ops + feedback.identity.read，且 projectAccess 有效；仅返 feedback_id/participation_id/person_id，并专项审计原因 |
| `complaint.create` | 原 project_id/subject/body/urgent；生成编号、责任人、首次响应时限及轨迹 |
| `complaint.assign` | `id,expected_revision,owner_id,response`；运营转派，不能借转派延长期限 |
| `complaint.respond` | 原 id/expected_revision/status/response；按受理/回复/解决/重开状态流，运营须有项目访问；投诉人可重开本人已解决工单 |

`feedbackImprovements[]`、`complaintEvents[]`、`feedbackSummary[]`、`cancellationReviews[]` 为新增集合。内部问卷与服务评价分别统计，少于 5 份时 average_rating/rating_distribution 为 null，breakdown_suppressed 为 true。`feedback[].can_manage` 依据实际项目角色，切换到 client 身份本身不会成为组织者。普通反馈、导出、工作台和普通审计列表不返回匿名映射；专项查询结果只临时显示于该条操作，默认演示角色不授专项权限。

`participationCounts` 新增 billable_headcount/billable_quote_revision_id；没有已核对报价为 null，不以报名人数自动代替。取消已确认报名可以产生 cancellationReviews，候补递补与费用核对分开。

`maintainParticipation(db:Sql)` 由 worker 外层事务调用，产生逾期投诉和改进任务的人工跟进通知；同一未解决周期只升级一次。当前首次响应默认普通 48 小时、紧急 4 小时，是产品内任务时限，不是外部送达或紧急救援承诺。

## 页面与保存边界

既有主体、资源草稿采用失焦后串行保存；版本变化停止自动覆盖，并提供载入最新版本。初建资源仍显式提交一次，避免失焦重复创建；之后进入既有草稿续填。可选本机缓存覆盖资源初建与已有资源编辑，按账号/供应商/资源/类别/schema 隔离，24 小时过期。只白名单普通字段，排除主体、联系人、证件、地址、自由说明、附件和财务资料。恢复直接更新 React 受控值；基线版本/schema 不一致须逐字段选择后基于当前服务器版本保存，恢复不触发自动提交。旧初建缓存先删除并安全过滤，来源不明或过期不恢复；存储被禁用时页面可继续输入和联网保存。语音为浏览器能力检测后录入、人工确认文字，写入未保存说明，不自动送审。

签到失败/离线时显示未同步，按账户/参与记录持久保存操作 ID、类型和时间，24 小时后失效；刷新后重填现场码或原因，联网手工重试仍使用原 ID，成功清除。不缓存姓名、电话、现场码和自由说明。资料领取与通知回执不绑定报告购买、营销订阅或新增公开照片授权。


离线草稿、PDF 处理限额与扫描队列的最终配置及接口见 `API-resource-offline-pdf-scanning.md`。
