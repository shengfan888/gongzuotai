# 运营内容版本 API

命令沿用 `POST /api/v1/commands` 的 `{action,payload}`、`Idempotency-Key` 和外层数据库事务。所有变更以条目 `expected_revision` 作乐观锁。文案类型为 `service_claim`（宣传声明）、`help`（帮助）、`service_scope`（服务范围）、`home_notice`（首页通知）；结构配置类型见后文。

## 读模型

`readCms(db, actor|null)` 返回：

- `cms_public`: 当前有效公开 DTO，字段为 `{id,slug,content_type,title,claim_text,version_no,published_at,review_due,is_demo}`。不返回凭据、作者、审核人或审核备注。未发布、已撤回、复审到期、证据失效的数值承诺不公开；live 不公开演示条目。
- `cms_entries`: 仅 ops，`{id,slug,content_type,revision,latest_revision_id,published_revision_id,publication_state,is_demo,versions:[{id,entry_id,version_no,title,claim_text,evidence_ref,reviewer,review_due,requires_evidence,status,author_id,reviewed_by,review_note,reviewed_at,created_at}]}`。版本内容不可覆盖。
- `cms_review_queue`: 仅 ops，待审版本列表，额外带 `slug/content_type`，只有指定且具备 `cms.review` 的另一名运营审核人可审核。
- `cms_reviewers`: 仅 ops，具备审核权限的有效运营账号 `{id,name}`，用于表单选择。

其余身份只有 `cms_public`，其他数组为空。首页读取 `cms_public.filter(item => item.content_type === 'home_notice')`；服务说明与帮助页面可按类型和 slug 取当前有效版本。

## 命令

- `cms.save`: `{id?,expected_revision?,slug,content_type,title,claim_text,evidence_ref?:uuid|null,reviewer?:uuid|null,review_due,quantified_claim?:boolean}`。ops。新条目不传 id；修改既有条目必须传 revision，类型和 slug 不可改变。每次保存追加一份独立草稿，原公开版本继续有效。review_due 为未来 ISO 日期时间。
- `cms.submit`: `{id,revision_id,expected_revision}`。ops；仅最新草稿，必须指派另一名具有 `cms.review` 的运营审核人。数值承诺由服务端识别，同时允许主动声明 quantified_claim；live 要求真实、有效、已批准证据文件。
- `cms.review`: `{id,revision_id,expected_revision,decision:'approved'|'rejected',note}`。仅指定审核人、ops + cms.review；禁止作者审核自己的版本。不会自动发布。
- `cms.publish`: `{id,revision_id,expected_revision}`。ops；仅最新且已批准、未过复审期限的版本，再次验证凭据。记录独立发布事件。
- `cms.rollback`: `{id,revision_id,expected_revision,reason}`。ops；只允许回到曾经实际发布过且仍获批准、未过复审期限、证据仍有效的历史版本。记录回滚人、原因和前后版本，不重写历史。
- `cms.withdraw`: `{id,expected_revision,reason}`。ops；即时停止公开，保留历史、证据及审计。

未完成真实渠道/凭据配置时，界面不得把演示内容称为真实承诺。文件证据保持受限访问，公开 DTO 不携带 evidence_ref。

## 结构配置与实际读取

三类能力分开：`cms.edit` 可 save/submit；`cms.review` 可审核本人被指定且不是自己创作的版本；`cms.publish` 可发布、回滚、撤回。审核不会自动发布，编辑不会即时覆盖当前有效指针。

`cms.save` 增加 `structured_data`。仅允许以下类型化对象，不接受脚本、任意 JSON Schema 执行器或未知字段：

| content_type | structured_data | 固定 slug |
| --- | --- | --- |
| business_scenarios | `{business_line,options:[{code,label,description?}]}` | `business-scenarios-` + business_line 中 `_` 转 `-` |
| resource_category | `{code,label,required_fields:string[],photo_slots:string[],form_schema:[Field],is_special:boolean}` | `resource-category-` + code 中 `_` 转 `-` |
| requirement_schema | `{business_line,fields:[Field]}` | `requirement-schema-` + business_line 中 `_` 转 `-` |
| plan_template | `{id,business_line,scenario,description,days,headcount,items:[{name,day,start_time,duration_minutes,unit,track?,notes?}],public_details?}` | `plan-template-` + id |
| service_hours | `{timezone:'Asia/Shanghai',schedule:[{days:[0..6],start:'HH:MM',end:'HH:MM'}],note}` | `service-hours` |
| complaint_info | `{channel:'in_app'|'phone'|'email'|'web',contact_label,contact_value,response_note}` | `complaint-info` |
| duty_contacts | `{primary:{name,contact},backup:{name,contact},coverage_note}` | `duty-contacts` |

`Field` 为 `{key,label,type:'text'|'number'|'textarea'|'select',required:boolean,options?:[{value,label}],min?:number,max?:number}`。字段标识限制为小写字母、数字、下划线并排除系统/敏感保留项；选择值唯一；最小值不能大于最大值。类别 required_fields 必须对应真实必填表单字段。

模板 public_details 使用 API-content 中同名结构，只承载明确获准公开的地区、人群、主题、预算参考及核验依据。模板不带供应商成本、客户私密资料或预订确认。

服务端 `readEffectiveConfiguration(db,{includePrivate?:boolean})` 返回 `business_scenarios[] / resource_categories[] / requirement_schemas[] / templates[] / service_hours / complaint_info / duty_contacts`。每项携带 `schema_version` 与 `cms_revision_id`；模板增加 `source_cms_entry_id`。它只读取当前已批准、已发布、未到复审日期的有效版本，并复核 live 环境的声明证据。默认 `duty_contacts=null`；即使调用普通 `readCms`，公开 DTO 也不包含该受限类型。

真实消费：需求表单、服务场景和项目创建/更新读取业务场景与附加 schema；模板库、收藏与模板复制读取有效模板；资源录入/送审使用有效类别叠加；帮助页读取服务时段与投诉入口；运营内部读取值班信息。渠道能力由服务器真实配置产生，CMS 文案或结构配置不会开启短信、地图、支付或模型能力。

需求提交使用 `requirements.custom_fields` 与 `requirements.custom_schema_revision_id`。`validateConfiguredRequirements(configuration,businessLine,requirements,{allowLegacy?})` 统一检查当前 revision、必填、类型、选项、数值界限及未知字段。allowLegacy 只允许本次完全未改 custom 字段的旧项目保持历史数据，不能用它绕过新表单校验。

初始字典由系统内置场景、资源类别和公开演示结构提供；新增或修订通过上述 `cms.save` 格式导入为草稿。批量维护时逐条提交该命令，每条保留自己的幂等键和回执，再走 submit/review/publish；不存在“导入即覆盖线上”的入口。公开预览包含字段标签、选项、模板安排和时段，历史修订不可覆盖或删除。
