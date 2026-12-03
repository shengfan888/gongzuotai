# 需求与现状总账（公开整理版）

整理日期：2026-12-03。汇总原始 36 张任务卡及后续 63 项产品、财务、协同、企微、部署和交接要求。用户原话、线程标识、真实租户证据和原始规范留在内部交接包。状态来自历史验收与现有记录，不等于生产验收。

最新范围说明见 [项目交接概览](PROJECT-HANDOFF-2026-12-03.md)。D 系列保留原矩阵的历史状态；部署入口已完成、生产应用尚未上线，按概览区分。

| 编号 | 需求 | 当前口径 | 相关文档／路径 |
|---|---|---|---|
| D-01 | D-01 冻结唯一需求字典和实施基线；唯一字典、三业务范围、页面/任务依赖、渠道状态与正式运行条件。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、docs/domain-dictionary.json |
| D-02 | D-02 工程脚手架与持续集成；网站与worker、隔离演示、配置、结构化请求编号与失败分类、CI和构建。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、package.json |
| D-03 | D-03 数据库迁移与跨模块不变量；正向迁移、复合外键、唯一性、不可变版本、幂等与金额约束；隔离恢复回退。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/db.ts |
| D-04 | D-04 手机号验证与账户生命周期；验证码生命周期、加密手机号、账户身份切换、号码重新验证与人工恢复工单。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/auth.ts |
| D-05 | D-05 组织项目角色与字段级授权；组织和项目邀请、期限与撤权；受限项目、文件、成本、反馈身份特殊授权；任务运行时重验。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/access.ts |
| D-06 | D-06 受限文件上传与媒体处理底座；上传意图、签名凭据、完成确认、hash重试去重、过期清理、原件/展示副本/缩略图、文档隔离与按次鉴权。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/upload-protocol.ts |
| D-07 | D-07 三业务线公开站点与设计系统；三业务同级官网、需求入口、模板/案例/资源筛选、收藏与授权素材、可访问空态。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/components/public-site.tsx |
| D-08 | D-08 运营CMS字典和服务内容审核；场景/类别/schema/模板/服务时段/投诉/值班配置版本，编辑审核发布分权与回滚，生效配置驱动真实表单。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/cms.ts |
| D-09 | D-09 供应商邀请主体与联系人验证；供应商邀请认领、重复主体加入、代录与本人确认，本机中英文OCR候选逐项确认后写入申请草稿。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/resources.ts |
| D-10 | D-10 分类资源与可售规格录入；分类schema、资源SKU、条件/时长/提前量/取消规则、同源库存、分类切换预览复制与未知信息。 条件显示/追加必填仅允许安全等于与包含，前后端共用。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/resources-schema.ts |
| D-11 | D-11 供应商价格档期与共享库存；单价、固定费、容量、多阶梯/折扣、适用有效期；日历可用/禁用、可信共享池占位及到期释放。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/resources-inventory.ts |
| D-12 | D-12 首资源六步向导与拍照上传引导；首资源向导续填、失焦保存、冲突保留输入、相机/相册、槽位正误示意、旋转裁剪副本与无法提供原因、语音转写确认。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/components/resource-views.tsx |
| D-13 | D-13 供应商审核上架到期与批量维护；字段审核、版本差异、补正/复审、材料到期、暂停影响项目；分类导入、逐行错误、冲突选择和草稿回滚。 类别复核周期经CMS发布后在下一次确认生效，默认90天，旧日期保持。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/resources.ts |
| D-14 | D-14 需求项目与八步服务状态；需求草稿/确认、顾问分派接单、八阶段门禁、暂停取消恢复、成员邀请与项目时间线。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/project.ts |
| D-15 | D-15 DIY模板资源地图与时间线；模板/自由编排、替换/备选/复制一天/撤销重做、稳定ID与并行时间、资源版本绑定和发布前复核。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/project.ts |
| D-16 | D-16 确定性预算约束与可解释推荐；最小货币单位、固定精度、人数/容量/阶梯/折扣统一估价，缺价保留，事实约束推荐。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/pricing.ts |
| D-17 | D-17 方案分支比较确认与并发保存；A/B分支逐项比较、并发409与本地输入保留、选择报价版、发布快照、双revision切换执行基线。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/project.ts |
| D-18 | D-18 按对象报价与内部成本权限；销售/采购报价与内部成本隔离、税费有效期、发送接受拒绝和不可变修订。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/commerce.ts |
| D-19 | D-19 合同销售订单与签署证据；合同审阅、双方签署证据、生效、补充协议；销售订单与逐项履约状态。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/commerce.ts |
| D-20 | D-20 采购询价接单与预订确认；询价回应/比选、采购审批接单、预订截止、部分确认/缺口解决、影响与历史记录。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/commerce.ts |
| D-21 | D-21 收付款退款与供应商结算；收应付款分开、独立财务复核、退款上限重试、对账结算发票、加密收款账户审核；可配置签名支付回调及异常队列。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/commerce.ts |
| D-22 | D-22 分对象协作页面与发布确认；本方视图、预览同一过滤服务、不可变发布、received与decision分开、乐观并发和限定文件下载。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/commerce.ts |
| D-23 | D-23 协作备注需求变更与成果验收；定位批注、普通协作与决策变更分开、影响行动落实门禁、受派人交付及独立验收。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/commerce.ts |
| D-24 | D-24 参与者报名代理登记与候补；本人/同行/儿童监护/代登记认领、容量候补、取消释放资格、四种人数和计费确认。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/participation.ts |
| D-25 | D-25 个人活动签到通知与资料领取；个人活动偏好、动态签到/补签、离线operation_id回传去重、通知资料授权与撤回、不依赖购买报告。 刷新后恢复同一操作编号，账户隔离、24小时过期，现场码和原因重填。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/participation-completion.ts |
| D-26 | D-26 匿名反馈服务评价与投诉闭环；调查/服务评价/投诉分对象、匿名投影/导出/小样本保护、特殊身份查阅审计、投诉编号责任人轨迹和改进任务。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/participation.ts |
| D-27 | D-27 私人旅行场景与签证保险旅拍工单；家庭与旅拍需求、签证保险受限清单与实际凭据、样片/修改/成品确认、服务版本和再确认。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/service-cases.ts |
| D-28 | D-28 企业活动扩展与制作交付链；企业场景、勘场/布局/进场/彩排/撤场、设计生产文件/打样/收货补发、人员排班与礼品确认。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/service-cases.ts |
| D-29 | D-29 VIP接待六服务与私密协调；VIP默认restricted、服务工单独立授权、接送/车辆/酒店/私宴/导览再确认；健康仅流程协助。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/access.ts |
| D-30 | D-30 管家执行就绪检查与运营收尾；主岗/备岗分别接受交接、执行前资源人员通知变更检查、现场异常闭合和口径明确的经营指标。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/operations-readiness.ts |
| D-31 | D-31 七类免费报告与安全生成导出；七类权限过滤事实包、指定源版本、缺失提示、异步草稿/审阅批准/修订副本、冻结版式和实际PDF导出。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/reports.ts |
| D-32 | D-32 付费模板商城订单与权益；模板版本独立审核发布、项目资料预览、订单/权益/退款分开、历史报告与重复下载权限。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/report-catalog.ts |
| D-33 | D-33 专家定制服务范围与交付；客户范围接受、专家接单、预付款/核验账期门禁、资料请求、附件多版本、修改/验收/追加报价及项目事实变更。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/expert-completion.ts |
| D-34 | D-34 案例社区分享增长与个人资料管理；脱敏案例/照片/纪念卡、独立审核撤回、点赞收藏、问答讨论投票举报、隐私申请和服务端分享归因。 | local_implemented_external_acceptance_pending | docs/requirements.yaml、docs/task-specs.json、src/lib/content.ts |
| D-35 | D-35 三业务线端到端验收与真实试点；企业完整链路、家庭登记旅拍、VIP改期隔离的合成HTTP演练；角色权限负向和手机界面。 | local_synthetic_verified_external_pilot_pending | docs/requirements.yaml、docs/task-specs.json、scripts/acceptance.ts |
| D-36 | D-36 部署恢复监控与运营交接；可复现本地构建、升级前备份、数据库附件校验及隔离恢复、失败/积压提醒、部署与回退手册。 | packaged_production_deployment_pending | docs/requirements.yaml、docs/task-specs.json、Dockerfile |
| P01 | 以原始规范为基础，从未开发状态规划并实现网站与多角色工作台。 | 已形成工程与多批交付 | AGENTS.md、DESIGN.md、docs/FRONTEND-TESTING.md |
| P02 | 持续推进当前环境可实现的功能；允许按实际需要委派子代理。 | 持续工作方式 | AGENTS.md、DESIGN.md、docs/FRONTEND-TESTING.md |
| P03 | 精准判断关联范围、避免过度测试与反复校验。 | 现行协作规则 | AGENTS.md、DESIGN.md、docs/FRONTEND-TESTING.md |
| P04 | 测试期明显分区、边框、标题、底色；按钮和输入明确；移动端主要操作可用。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | AGENTS.md、DESIGN.md、docs/FRONTEND-TESTING.md |
| P05 | 品牌精修和装饰动效后置；要求写入文档。 | 已写入 AGENTS/DESIGN/FRONTEND-TESTING | AGENTS.md、DESIGN.md、docs/FRONTEND-TESTING.md |
| P06 | 先后台优化并保留既有可联调版本；前端曾暂缓，后续明确恢复执行。 | 历史暂缓已被 12-02 后续授权替代 | AGENTS.md、DESIGN.md、docs/FRONTEND-TESTING.md |
| P07 | 完整汇总各相关窗口需求、沟通、执行，提供 ZIP。 | 本轮交付 | AGENTS.md、DESIGN.md、docs/FRONTEND-TESTING.md |
| P08 | 用当前 gh 创建同名公开 GitHub 仓库，并实际推送到远端。 | 本轮发布；结果见发布记录 | AGENTS.md、DESIGN.md、docs/FRONTEND-TESTING.md |
| U01 | 项目管理方可以编辑客户需求，并保留权限和变更记录。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| U02 | 注册或提交需求时至少完成一次手机号收集；运营代录填写客户号码。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| U03 | 操作日志收起或置于次级位置，不占主页空间。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| U04 | 资源增加分类、导航和快速选择。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| U05 | 客户入口突出方案与交互；合作方入口突出资源与商业价值。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| U06 | 首页私人旅行改为旅游，采用易理解标签；增加跟团游、门票、签证、邮轮。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| U07 | 企业活动并入商务接待，增加红色党建分区。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| U08 | 增加我是合作方；整合资源、方案案例，并展示资质和项目案例。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| U09 | 供应商管理支持发布需求及按需求类型匹配、批量短信邀请。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| U10 | 企业资料渐进补齐；初次登记只要求名称、联系方式、服务行业、企业介绍。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| U11 | 资源目录导航改为公司简介，并调整对应内容。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| U12 | 登录按钮统一为登录；身份选择优先用户、项目运营、供应商、参与者、财务、报告专家。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| U13 | 付款方、项目、金额、时间分开关联，迁移线下账款整理而不重复录入。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| U14 | 提供免登录的项目进度分享；公开内容与内部资料分离。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| U15 | 拉起已交付版本联调，新旧预览和数据隔离。 | 已有本地实现/历史合成验证；真实业务按外部条件验收 | docs/PRODUCT-PLAN-2026-12-02.md、docs/PRODUCT-DELIVERY-2026-12-02.md |
| F01 | 收付款凭据智能识别、预填写和人工核对，保留原件与识别来源。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| F02 | 收付款多账户支持编辑、停用恢复和历史保留。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| F03 | 客户多付留给下次活动：客户余额归属、跨项目分配和待退占用。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| F04 | 流水号选填，支持多种关联号码及后补。 | 选填已实现；多号码关联待实施 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| F05 | 真实交易时间、到账时间选填，未知不以单据/上传时间代替。 | 既有字段已选填；提示及来源精度待补 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| F06 | 凭据标题、实际附件与补充说明分开。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| F07 | 服务取消退款按确认依据区分成本、扣费、实际退款和承担方。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| F08 | 复收明确为真实重复收款，退回客户不收手续费；与系统重复录入分开。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| F09 | 开票和用印与项目、订单、文件版本和实际回执关联。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| F10 | 供应商正式申请对齐外部用友系统，初期轻量登记不增加负担。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| F11 | 用友项目文档按模板形成费用明细，运营与财务协作，付款状态有真实依据。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| F12 | 用友指真实财务/企业管理系统；网址和登录不等于 API 已授权。 | 术语已确认；实际产品/API版本待核对 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| F13 | 已核对用友协同目录及报销单、付款单可见字段；收款侧和付款明细未核对。 | 截图分析完成；尚未实施同步 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| F14 | 电脑、手机录音文件可导入、绑定项目、播放，并逐步转写与提炼建议。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| F15 | 先行程路线，再按住宿条件查携程酒店，与内部资源及后台任务形成候选。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PRODUCT-PLAN-2026-12-03.md、docs/YONYOU-FORM-MAPPING-2026-12-03.md |
| C01 | 项目沟通以普通微信群为主，首期本机选群/时间范围导入，后续增量采集。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PROJECT-COLLABORATION-PLAN-2026-12-03.md |
| C02 | 通过群和成员备注辅助识别项目成员；备注、昵称及真实主体分开核对。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PROJECT-COLLABORATION-PLAN-2026-12-03.md |
| C03 | 项目关联客户群、执行群、供应商群等来源，支持一群多项目和一人多主体。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PROJECT-COLLABORATION-PLAN-2026-12-03.md |
| C04 | 整理沟通事项、承诺、决策、待回复和变更，判断谁在等谁。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PROJECT-COLLABORATION-PLAN-2026-12-03.md |
| C05 | 沟通产物与项目、任务、文件版本关联，保存依据和认可/执行版本。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PROJECT-COLLABORATION-PLAN-2026-12-03.md |
| C06 | 供应商报价归档、条件提取、版本历史、同条件比较和采购引用。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PROJECT-COLLABORATION-PLAN-2026-12-03.md |
| C07 | 根据沟通、交付和资金事实持续分析项目，形成有依据的工作建议及计划。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PROJECT-COLLABORATION-PLAN-2026-12-03.md |
| C08 | 后台采集、解析、查询和业务任务协同推进，保留进度、失败和恢复状态。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PROJECT-COLLABORATION-PLAN-2026-12-03.md |
| C09 | 提高效率及方案质量：减少翻群找文件和重复录入，检查路线、预算、资源和体验。 | 需求或方案已记录；本批新增功能尚未实施 | docs/PROJECT-COLLABORATION-PLAN-2026-12-03.md |
| W01 | 核对当前企微可访问、使用、集成的功能、开放范围、限制和上限，保留官方依据。 | 历史后台只读盘点及目录已完成 | docs/API-wecom.md、docs/wecom-capabilities/STAGE2-REVIEW.md |
| W02 | 机器人授权问题不再作为本次企微工作的重点或阻塞。 | 范围已确认；不代表排除后来明确要求的官方 ClawBot | docs/API-wecom.md、docs/wecom-capabilities/STAGE2-REVIEW.md |
| W03 | 存档备案准备期间先完成不依赖存档的功能。 | 已有接入代码/历史合成验证；真实渠道或生产环境待验收 | docs/API-wecom.md、docs/wecom-capabilities/STAGE2-REVIEW.md |
| W04 | 展开日程、单席位存档、微信客服和审批查询的收集、发放及编排能力。 | 已有接入代码/历史合成验证；真实渠道或生产环境待验收 | docs/API-wecom.md、docs/wecom-capabilities/STAGE2-REVIEW.md |
| W05 | 使用微信内官方 ClawBot，接入独立 Agent 后端，传递工作台指令与状态。 | 已有接入代码/历史合成验证；真实渠道或生产环境待验收 | docs/API-wecom.md、docs/wecom-capabilities/STAGE2-REVIEW.md |
| W06 | 将这些能力打包为独立项目/模块，按职责拆分并兼容未来功能。 | 已有接入代码/历史合成验证；真实渠道或生产环境待验收 | docs/API-wecom.md、docs/wecom-capabilities/STAGE2-REVIEW.md |
| W07 | 存档连接覆盖席位授权范围内群聊/对话；收集与指令执行分开。 | 已有接入代码/历史合成验证；真实渠道或生产环境待验收 | docs/API-wecom.md、docs/wecom-capabilities/STAGE2-REVIEW.md |
| W08 | 客服作为受限指令入口和出口，回复遵循用户请求及平台窗口。 | 已有接入代码/历史合成验证；真实渠道或生产环境待验收 | docs/API-wecom.md、docs/wecom-capabilities/STAGE2-REVIEW.md |
| W09 | 日程与审批用于身份鉴权和状态同步，不直接代替付款等业务事实。 | 已有接入代码/历史合成验证；真实渠道或生产环境待验收 | docs/API-wecom.md、docs/wecom-capabilities/STAGE2-REVIEW.md |
| W10 | 补齐工作台绑定/指令界面、独立 Agent、日程审批同步和联调，存档预留接口。 | 已有接入代码/历史合成验证；真实渠道或生产环境待验收 | docs/API-wecom.md、docs/wecom-capabilities/STAGE2-REVIEW.md |
| S01 | 将阿里云连接做成本机调试技能，复用已授权访问，不反复询问同一授权。 | 历史窗口已创建连接能力；凭据不随交接包分发 | docs/DEPLOYMENT.md、deploy/nginx/sfgj8888.conf |
| S02 | 核对服务器备案资格、控制台入口和实际限制，区分服务器产品条件与网站备案。 | 历史问题与解释完整保留；不作为当前法规或套餐结论 | docs/DEPLOYMENT.md、deploy/nginx/sfgj8888.conf |
| S03 | 在必要范围内操作用户已登录浏览器，遇到用户本人操作环节交回。 | 历史已执行 | docs/DEPLOYMENT.md、deploy/nginx/sfgj8888.conf |
| S04 | 为官网、工作台和各身份规划域名及路径。 | 历史方案已实施域名入口 | docs/DEPLOYMENT.md、deploy/nginx/sfgj8888.conf |
| S05 | 实际域名确定为 example.com，纠正最初 example.com 的字母差异。 | 用户明确确认 | docs/DEPLOYMENT.md、deploy/nginx/sfgj8888.conf |
| S06 | 保留原 www 官网，主域名跳转；work 子域名统一登录，其他身份用路径区分。 | 历史 DNS/HTTPS/跳转已验证；应用尚未部署验收 | docs/DEPLOYMENT.md、deploy/nginx/sfgj8888.conf |
