# 合作方基础登记与项目需求邀请

本批新增迁移 `036_supplier_sourcing.sql`。迁移已在独立验证数据库及新版 3101 的独立演练目录执行，未迁移根 `.data`，未切换或重启 3000 冻结联调服务。整批构建、实际浏览及交付地址见 [交付记录](PRODUCT-DELIVERY-2026-12-02.md)。需求截止与参考报价有效期的界面统一明确使用北京时间，保存与编辑回显不依赖浏览器所在时区。

## 基础登记

`supplier.registration.save` 接受 `display_name`、`introduction`、`business_categories[]`、`contact:{phone}` 或 `contact:{use_registered_phone:true}`。`submit:true`（默认）仅要求名称、联系方式、至少一个行业、介绍四项；`service_regions[]` 选填。草稿可 `submit:false`。更新携带 `supplier_id` 和 `expected_revision`；未修改号码可省略 `contact`。

自助登记复用本人已有 owner 主体；多个主体时须明确选择。工作人员可代录，记录 `source_note`、操作者与 `pending_self_confirmation`。新建遇同名主体会要求核对已有档案。`supplier.invite` 可指定已有 `supplier_id`，认领和重发继续绑定原主体。本人通过 `supplier.registration.confirm` 核对代录资料。

普通工作台和命令回执仅返回联系方式存在状态。专用 `GET /api/v1/suppliers/:id/contact`（`readSupplierBusinessContact`）仅运营或本方 manage 岗位可读取，审计访问、no-store；号码按独立用途加密，手填不标记短信已验证。登记不更换登录号码、不自动订阅短信。

`registration_status`、`review_state`、`cooperation_status` 独立。介绍、展示名及服务能力修改保留已核验资格；法律名称、主体类型、登记编号、登记地区改变触发资格复核。既有 `supplier.application.confirm/submit/review` 继续负责正式主体核验；公开资源发布、正式采购、结算门禁保留。

## 项目需求与接收名单

运营从供应商管理创建需求，`GET /api/v1/sourcing?project_id=...` 返回授权需求、接收人答复和通知状态。`offset` 分页读取运营需求（每页 20 条），`demand_id` 定向读取某项需求及 `selected_demand`，`recipient_offset` 分页读取该需求的答复或供应商自己的邀请（每页 50 条）。响应 `demand_pagination/recipient_pagination` 包含 `offset,limit,has_more`；界面提供前后页，历史记录和每家答复可继续读取。供应商只获得其有效 catalog 岗位所属主体的邀请和答复，且对外版本不含项目编号、客户身份、内部预算、项目自由备注或内部附件。

命令均走现有 `/api/v1/commands` 的幂等与授权校验：

| 命令 | 必要输入与行为 |
|---|---|
| `sourcing.save` | `project_id,title,scope,industries[],resource_types[],due_at`；行业/类型至少一项。省略地区、日期、数量时从项目白名单字段带入；`public_budget_minor` 默认空，显式填写才对外展示。更新携带 `id,expected_revision,change_note`，每次生成独立版本，旧邀请失效。 |
| `sourcing.preview` | `id,expected_revision`；按行业/资源能力、地区、合作状态和接收偏好输出匹配依据、排除原因和接收方式，保存 15 分钟有效的预览。地区缺失作为待核对候选，不推断覆盖全国。候选限 500 条并标记截断。 |
| `sourcing.publish` | `id,expected_revision,preview_id,supplier_ids[]`；只能选预览内仍有效对象，最多 100 家。每家一条站内邀请，每版本同一经验证号码短信去重。 |
| `sourcing.respond` | `recipient_id,expected_revision,response,note`；意向为 `interested/unavailable/needs_info/quoted`。参考报价另需 `quoted_minor,valid_until`。只能答复本方当前、未撤销、未过期版本。 |
| `sourcing.recipient.revoke` | `id,expected_revision,recipient_id,reason`；撤销一家邀请和未发送任务。 |
| `sourcing.close` | `id,expected_revision,reason`；关闭全部接收并取消未发送任务。worker 同步处理过期。 |
| `sourcing.convert` | `id,expected_revision,recipient_id,recipient_revision`；选定有意向或参考报价者，调用原 `supplier_request.create`。合作方须先按既有流程获得项目权限，未授权会明确拒绝；不会自动扩展项目可见范围。意向报价不自动变成正式报价或采购。 |

已发布版本由数据库触发器保护，旧答复留存。需要变更时保存新版本、重新预览、重新发布；不以新内容覆盖旧短信或报价。

## 独立订阅与短信实际状态

`supplier.sourcing.preference.save` 仅本方 manage 岗位本人可操作，输入 `supplier_id,expected_revision,receive_demands,sms_enabled,categories[]`，绑定本人经验证的登录号码为指定接收人。用途为 `supplier_sourcing`，不复用活动通知同意，也不将工作人员代填业务联系号作为发送目标。关闭接收、短信或改变指定人会取消尚未发出的任务。

复用现有自有业务通知网关及 HMAC 回执协议。还需两个独立配置，未齐备时保持人工跟进：

- `NOTIFICATION_SUPPLIER_SOURCING_APPROVED=true`：实际通道和本用途模板已获准并完成验收后设置。
- `NOTIFICATION_SUPPLIER_SOURCING_TEMPLATE`：网关认可的供应商需求模板标识；和现有 `NOTIFICATION_GATEWAY_URL/SECRET` 配套。

这两个配置不是服务已验收的证明；本地测试只验证协议和状态机。真实渠道及模板必须另行验收。短信只提醒登录查看，不包含需求详情或客户私密信息。

状态分别为排队 `queued`、发送中 `sending`、渠道受理 `accepted`、有签名回执送达 `delivered`、失败 `failed`、人工跟进 `manual_required`、未知 `unknown`、取消 `cancelled`。外呼后超时、错误响应、进程中断或受理后超时没有回执，需求短信转 `unknown`，不自动重发；以后可由有效签名回执核定结果。没有发起外呼的记录不接受送达回执。每号码每小时最多三项需求短信，发送前再次检查当前需求、订阅与权限；不同 worker 的频率判断以锁串行。

## 本批验证

定向 `tests/supplier-sourcing.test.ts` 使用独立临时 `DATA_DIR`、内存 PGlite 及本机受控网关，覆盖四项登记、保留资格、隐私、认领复用、地区未知候选、名单与短信去重、版本失效、项目正式授权门禁、无通道、真实回执与未知防重试。与既有 `notifications.test.ts` 的直接关联检查均通过。随后仅针对分页补充 `supplier-sourcing-pagination.test.ts`，验证历史需求、超过一页的答复及新登记客户同账号切换供应商身份，未重跑已有场景。没有调用真实短信服务。UI 使用共享 Panel、表单、按钮和分类导航；整批构建和代表性桌面/手机浏览由集成任务统一执行，本领域没有另跑 build 或整套回归。
