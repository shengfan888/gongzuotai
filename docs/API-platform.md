# 平台接口补充

所有业务写入均使用 `POST /api/v1/commands`，请求为 `{action,payload}` 并带 `Idempotency-Key`。金额为整数最小货币单位。更新对象传入最新 `expected_revision`；冲突返回 409。请求来源须为同源，认证 Cookie 为 HttpOnly。

接口错误含稳定 code、中文 message、可选 field_errors 和 request_id。私有响应与文件不缓存。重复请求核对请求哈希与当前授权指纹，撤权、身份切换或权益变化后不返回旧的敏感回执。

## 账户与读取

- `GET /api/v1/health`：数据库连接、运行模式和渠道能力。
- `GET /api/v1/session`：当前身份、允许的组织/角色上下文，演示模式下返回演练身份。
- `GET /api/v1/workspace?project_id=UUID`：各领域过滤后的可见 DTO。列表有明确上限，当前用于首期运营规模。
- `POST /api/v1/auth/phone/challenges`：`{phone,purpose}`；purpose 为 login/register/change_phone/supplier_invite。
- `POST /api/v1/auth/phone/verify`：`{challenge_id,code}`；只在成功验证后关联账户。
- `POST /api/v1/auth/context`：`{role,org_id?}`；只能选择实时有效的组织成员或受授岗位。
- `POST /api/v1/auth/logout`：撤销当前会话。
- `POST /api/v1/auth/demo`：`{user_id}`；仅隔离演示可用。

手机号更换必须在发起换号的登录会话内重新验证。已绑定其他账号的号码拒绝自动合并，可提交 `account.recovery {reason}`。`account.recovery.respond {id,expected_revision,status,response}` 由运营记录人工处理情况，本接口本身不修改他人身份或绕过验证。

## 项目与方案

- `project.create`：name/business_line/scenario、start_date/end_date 可选、target_headcount、budget_minor 可选、requirements、consent_service=true。
- `project.update`：id/expected_revision 与需修改的字段，仅需求/方案/定价阶段直接编辑。
- `project.confirm`：id/expected_revision，需有城市与目标。
- `project.assign`：id/expected_revision/owner_id/reason，运营分派或本人接单。
- `project.customer.assign`：id/expected_revision/customer_user_id/customer_org_id?/reason，运营为尚未指定客户的早期项目绑定客户主体及有效管理成员，清除旧需求确认。已有客户主体不能直接替换。
- `project.transition`：id/to_stage/reason，运营按八阶段及真实子状态门槛推进；暂停后只能恢复原阶段，并重新检查该阶段的条件。
- `project.member.add/remove`：运营显式管理具体项目资格，组织成员不自动加入项目。
- `template.clone`：template_id、name、target_headcount、consent_service=true，可选日期、预算、scenario、requirements。来源字段保留。
- `plan.save`：project_id、id?/expected_revision?、title、items。items 有稳定 id、多日时间、并行 track、locked、optional、资源及规格引用、数量与估计单价。每次保存均不自动确认预订。
- `plan.clone`：id/title?，复制为待重新询价的新分支。
- `plan.release`：id/expected_revision，生成不可变版本，不切换执行基线。
- `plan.activate`：id，运营核验客户报价、必要各方认可及采购预订后设置执行基线。
- `planning.recommend`：project_id/category?，返回规则筛选理由、排除原因与未确认信息。
- `planning.estimate`：project_id/rule，规则见 `src/lib/pricing.ts`。估算规则随方案 item 的 pricing_rule 保存，计费人数不取代报名/出席人数。

## 文件与报告

`POST /api/v1/uploads` 使用 multipart：file、purpose、project_id?、visibility、rights_confirmed。最大 20 MB，图片解码后另存无多余元数据的展示图和缩略图；原件受限。PDF 先隔离并人工复核。身份、健康、签证、保险、财务和合同强制私有。

`GET /api/v1/assets/:id` 每次检查资格，默认展示副本；`?variant=thumbnail` 为缩略图；`?variant=original` 仅上传者或明确授权的工作人员。企业品牌原件同时受当前企业成员资格约束。参与者领取文件需有效发布范围、同项目确认资格及未撤回资料。

`asset.review {id,decision:approved|rejected,note}` 要求相应审核岗位。财务材料只能由财务审核；特殊资料需显式 `asset.sensitive.review`。`asset.revoke {id}` 保留历史并停止新访问。

- `report.create`：project_id/report_type/tier/template_id/audience，生成带来源快照的异步草稿。
- `report.retry`：id，失败后重排队。
- `report.update`：id/expected_revision/sections，修改未批准草稿。
- `report.approve`：id/expected_revision，人工批准。
- `report.export`：id/format:html|pdf，单独排队。
- `GET /api/v1/report-exports/:id`：只向发起导出的用户交付，并再次检查当前项目权限与付费权益。
- `report.purchase`：project_id/template_id，建立待核验购买单；付款动作见 API-commerce。
- `expert.create/scope/accept/start/deliver/review/close`：范围、接受、开始、文件交付、明确 decision=accept|request_changes、结案各自推进。受接受范围不可原地修改。

## 审计与运营

写入以领域事件记录操作者、版本、对象和必要说明，不把匿名身份映射输出到普通审计 DTO。`operationsSummary` 仅运营可见：阶段分布、实际顾问接单样本、逾期报价/预订/任务以及报告和待人工通知事件计数。指标定义随 DTO 返回，空样本不制造平均值。

部署命令可显式授予岗位：`operator:grant -- --user-id UUID --role ops --cms-review`；特殊附件审核增加 `--sensitive-review`。只能作用于已验证有效账户，变更后撤销原会话。正式环境禁止演示用户。
