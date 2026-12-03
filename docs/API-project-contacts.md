# 项目需求联系信息与后台编辑

本批只实现后台，不改前端。2026-12-02 冻结的稳定预览使用独立编译产物与迁移目录；根目录本批迁移尚未对联调数据库执行。新前端联系信息采集、补填和受限查看入口待后续接入，不能将后台接口可用表述为完整页面流程已交付。

## 提交需求

以下命令均经过同一个创建门禁：`project.create`、`template.clone`、`publication.clone`。原有业务字段不变，新增顶层 `contact`，不得放进 `requirements`。

```json
{"contact":{"phone":"19912340001"}}
```

示例仅为合成测试输入，实际提交须填写本次服务的联系手机号。大陆手机号为 11 位；境外号码使用 `+国家区号`。空格、括号和连字符会规范化。显式填写的号码只标记 `unverified`，不证明号码归属、可接通或已经短信验证。

客户也可传 `{"contact":{"use_registered_phone":true}}`，或省略 `contact`。此时仅复用当前客户本人账户中真实存在、可解密且有验证时间的 `phone_cipher`。只有 hash 的历史演练身份不能复用，会返回 `PROJECT_CONTACT_REQUIRED`，不会猜测或填充种子号码。mock OTP 账户复用的号码仍标记 `unverified` 和 `is_demo:true`。

运营代建必须显式提交 `contact.phone`，不能省略，也不能用 `use_registered_phone` 将操作员自己的注册号码代替客户号码；缺失返回 `CUSTOMER_CONTACT_REQUIRED`。指定客户组织或执行 `project.customer.assign` 不能替代联系信息采集。

`contact.phone` 与 `contact.use_registered_phone` 只能二选一。普通需求中的电话类字段，包括嵌套的 `phone`、`contact_phone`、`mobile`、`联系电话`、`手机号` 等，以及明确标注为联系电话的文字，会返回 `CONTACT_IN_REQUIREMENTS`。业务编号、预算等普通数字不按手机号拒绝。客户端应把号码保留在独立的联系表单状态，不纳入需求草稿、需求 JSON 或普通日志。

## 联系方式查询与更正

`GET /api/v1/projects/:project_id/contact` 使用当前登录会话、独立项目授权和 `private, no-store` 响应。返回结构：

```json
{
  "project_id":"项目 UUID",
  "required":false,
  "can_update":true,
  "contact":{
    "phone":"本次受限查询可见的号码",
    "source":"provided",
    "verification_status":"unverified",
    "verified_at":null,
    "is_demo":true,
    "revision":1,
    "updated_at":"ISO 时间"
  }
}
```

缺失时 `contact:null`、`required:true`，不存在一个虚构的可回拨号码。来源为 `provided` 或 `registered_account`；核验状态为 `unverified` 或 `account_verified`。后者仅表示复用了正式账户已验证的号码，不代表本次服务另行核验通过。

默认允许项目创建人、当前负责人，以及当前客户身份下、同客户组织的有效项目 `owner`／`client` 成员。仅有企业组织成员身份不授予项目访问；成员过期或撤销立即失效。其他人员需显式 `project.contact.read` 或 `project.contact.write`，且仍必须满足项目自身权限与私密项目范围。普通运营身份、财务、供应商、参与者和专家不会因为能看到项目就获得电话号码。联系人权限不扩大私密需求字段权限。

`project.contact.save` 仍通过统一命令接口提交：

```json
{
  "action":"project.contact.save",
  "payload":{
    "project_id":"项目 UUID",
    "expected_revision":0,
    "contact":{"phone":"19912340001"}
  }
}
```

首次补填使用 `expected_revision:0`；更正使用当前联系人版本。冲突返回 `VERSION_CONFLICT`。保存需要项目写权限和联系人写权限，只返回 `project_id`、`revision`、`contact_present`、`source`、`verification_status`、`verified_at`、`is_demo`，不返回完整或掩码号码。更正联系人不修改登录绑定、OTP 记录、项目需求版本或历史方案／报价／合同／报告。

正式运维可通过 `scripts/grant-operator.ts` 为经核验的运营账号显式配置 `--project-contact-read` 或 `--project-contact-write`；后者同时授予读取。CLI 已接线，本批没有对真实账号授予权限。

## 编辑需求与版本关联

`project.update` 继续沿用原有项目写权限与 `expected_revision`，可在需求确认、方案定制、价格调整阶段处理。私密字段仍只由原有创建人、负责人或 `project.private_requirements` 授权人员修改。

| 实际变化 | 后台行为 |
|---|---|
| 空更新或值未变化 | 不增加项目版本，不失效方案或报价 |
| 仅标题勘误 | 增加项目版本并审计；保留需求确认、方案和报价状态 |
| 业务线、场景、日期、人数、预算、需求内容变化 | 清除 `confirmed_at` 与 `confirmed_by`，清除选定报价方案；旧草稿／审核中／已发布方案与未接受报价标记 `superseded` |
| 已存在接受报价或未作废合同后修改需求范围 | 返回 `CHANGE_REQUEST_REQUIRED`，必须通过现有变更链处理 |
| 改为贵宾接待业务线 | 同时把项目可见范围收紧为 `restricted`；改出贵宾业务不会自动扩大范围 |

失效只改变状态和版本计数，不重写旧方案条目、计费人数、金额、报价行或报告来源快照。更新响应包含 `requirements_changed`、`invalidated_plan_count`、`invalidated_quote_count`，范围变化时还提供 `next_step`。

后续顺序为：重新确认需求 → 从旧方案复制并核对数量、计费和资源 → 发布新方案 → 创建或修订报价。已经失效的报价不能继续发送或接受，失效方案不能被新报价引用。需求变更后，在重新确认前不能发布新方案。项目更新、报价创建／修订／接受、方案选择与发布使用项目优先的行锁顺序，防止旧报价在需求调整期间被接受。

新需求确认及推进至方案、价格、合同阶段须有实际保存的联系信息；历史缺号项目需通过独立命令补填，演练环境不跳过。早期项目暂停时，可依据暂停前阶段重新确认，再恢复。历史已签约履约资料不因本次联系门禁被改写。

## 存储与可见范围

`033_project_contacts.sql` 新增独立 `project_contacts` 表。号码使用 AES-256-GCM 加密，项目 UUID 作为认证附加数据；源账号密文解密后重新按项目密钥域加密保存。不存在手机号明文列，也不复制到 `projects.requirements`。

联系人查询仅记录访问者、项目和联系人版本；保存审计只记录版本、来源与核验状态。普通项目投影会防御性移除结构化联系字段。联系人查询不能经 `executeCommand` 返回，因为通用命令回执需要持久保存结果。

带 `contact` 的新请求和 `project.contact.save` 使用独立域前缀的 HMAC 请求摘要，避免低熵号码落入可枚举的裸 SHA256 指纹。其余历史命令保留原摘要以兼容既有重放。回执仅存无号码结果，旧权限回执仍使用既有授权指纹检查。

## 本批验证

以下领域检查仅使用内存数据库与临时 `DATA_DIR`，未运行根数据库迁移、未启动默认端口、未修改前端。集中执行 `tests/project-contacts.test.ts`、`tests/core.test.ts`、`tests/platform-completion.test.ts` 的 7 项直接关联检查；首轮 5 项通过，修复暂停阶段确认边界与一个合成资料参数类型后，仅重跑受影响的 2 项，均通过。随后补齐方案选择的锁后重读，增加失效方案不能重新选入的断言，仅重跑该相邻场景 1 项，通过。整批生产构建及独立端口 HTTP 接线也已通过，见 [本批变更记录](CHANGESET-2026-12-02.md)。

覆盖三个创建入口的缺号拒绝和显式采集、实际注册密文复用、运营不得代用本人号、演练缺号不能绕过、账户手机号不被联系信息修改、受限读取／成员过期、加密与幂等回执隔离、报告和列表无联系信息、联系人乐观并发、空更新／标题更正、旧计划与报价失效、原快照金额保留、需求编辑与报价接受互斥、VIP 可见范围收紧。并发用例在内存 PGlite 事务队列执行，不声称已完成生产 PostgreSQL 并发压测。

前端未接入，所以缺少可复用号码的账号在调用新后台时会得到补填错误；不提供演练绕过，不宣称本轮完成页面操作验收或真实电话回拨、真实短信验证。
