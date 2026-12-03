# 数据、权限与保留策略

## 数据归属

独立服务使用独立数据库所有者、迁移和运行账号；不引用工作台 users/project/orders 表。工作台用户以 issuer + subject_ref 表示，项目等使用 host_resource_ref 映射。现有 `030_wecom.sql` 中的用户外键属于旧实现，需由适配层映射迁移，不能直接复制为独立项目建表。

| 数据组 | 主要字段/唯一键 | 用途 |
|---|---|---|
| connections / credential_versions | tenant、connection、provider、corp/app、secret_ref、version | 配置和凭证引用；不存明文 Secret |
| grants / identity_links | tenant、issuer、subject、provider、account、peer、authz_revision、revoked_at | 授权和实名绑定；显示名不作唯一键 |
| capability_evidence | tenant、connection、operation、scope、checked_at、evidence_ref | 真实验证及其适用范围 |
| callback_inbox | tenant、connection、callback、delivery_hash、payload_cipher、key_version、state | 先持久再 ACK；传输去重 |
| jobs / operation_receipts / intent_claims | tenant、connection、subject、operation、intent_ref、idempotency_key、request_hash、lease_generation | 操作结果、串行、同一意图去重与未知结果核对 |
| module_outbox / consumer_positions | tenant、connection、event_id、position、resource_revision | 事务事件发布与增量消费 |
| calendar_resources | tenant、connection、app、provider_id、revision、provider_snapshot_hash、host_ref | 应用所有权及日程映射 |
| archive_streams / checkpoints | tenant、CorpID、stream_id、seq、lease_owner、generation | 企业存档唯一采集流 |
| archive_cipher / archive_projection | tenant、stream、seq、msgid、key_version、content_state、source_ref | 密文与明文查询投影分开 |
| media_objects | tenant、module、source_ref、object_key、digest、scan_state、retention_at | 私有媒体及可用性，不公开裸对象地址 |
| kf_conversations / kf_messages / reply_budgets | tenant、connection、open_kfid、peer、message_id、state、quota_revision | 客服双向历史、状态和原子额度预留 |
| approval_records / mappings | tenant、connection、sp_no、template/field、revision、host_ref | 审批源状态及模板映射 |
| access_audit / deletion_jobs | tenant、actor、purpose、resource、action、result、trace、key_version | 访问、变更和保留期处理 |

所有唯一索引、外键、缓存键、锁键和对象存储路径均包含租户/流的必要范围。跨租户读取返回不可见，不泄露资源存在性。高敏感投影使用独立数据库角色；运行账号不使用迁移所有者权限。

## 权限分层

集成管理只允许登记连接、查看脱敏健康和组织验收，不默认包含聊天原文、客服资料、财务表单。目标权限按操作注册：calendar.read/write、archive.metadata/read/media/sync、customer_service.read/send/assign/sync、approval.read/sync；实际字符串见 spec，全部有 wecom 前缀。

ops、finance 等工作台角色只是授权条件之一。工作台授权接口应返回可见资源约束与用途，服务查询层据此裁剪，出队时再次确认。archive.metadata 不能升级为 archive.read；客服账号使用权限不能升级为读取普通会话存档；批准某一审批摘要不等于公开附件全部字段。

agent 工具只收到完成任务必要的投影，敏感附件通过短时、受权的工作台读取路径。普通客户的客服会话不能调用内部审批和存档工具。不同 provider 的 userid/external_userid/ClawBot peer 使用各自命名空间，只能经明确绑定关联。

## 密钥和媒体

生产密钥由受控 SecretStore/KMS 提供，独立服务随机生成数据加密密钥并记录 key_version。平台 Secret、回调 Token/AES key、存档 RSA 私钥、存储加密密钥分开。不能复用工作台 APP_SECRET 作为新服务全部密文的长期密钥。

旧回调密文目前依赖工作台 APP_SECRET 派生；迁移过程在受控环境读取旧密钥，解密后用新数据密钥重新加密，逐条核对摘要。完成备份恢复和旧记录重封装前不能销毁旧密钥。平台公钥版本和本地存储密钥版本是两个维度，不共用编号。

存档私钥只给解密 worker，不给普通 API、模型、浏览器或客服 worker。明文按组织允许的用途处理；日志、指标、错误和 trace 不含正文或带凭证 URL。媒体下载域名和重定向目的地按 provider 白名单验证；不允许用户提供任意 URL 使服务访问本地或云元数据地址。

文件先进入私有隔离区，校验真实 MIME、大小、完整性并按项目素材扫描规则处理。扫描未完成/失败、权限撤回、超过保留期的文件不提供内容。GET media 每次鉴权；首版不提供永久外链，不接受任意对象存储 key。

## 保留、删除和派生数据

以下是项目初始运维默认，不是平台规定：事件发件箱保留 30 天；脱敏操作回执 90 天；密文回调在模块处理成功 30 天后清理。异常/未处理记录不因常规清理而无声删除，应进入有告警的到期处理。具体生产值由组织配置且留审计。

回执正文到期不等于允许重做外部动作。保留最小 intent_claim / 幂等墓碑至对应业务意图失效并超过所有允许的任务重放窗口；其保留期由部署策略明确，不能短于 90 天。unknown 操作及关联资源冻结在解决前不进入普通清理。超出可证明去重窗口的旧任务拒绝自动重发，交由有权限人员重新核对，而不是把无记录当成尚未发送。

存档明文、媒体、客户资料、审批附件的保留期必须明确配置后才启用生产明文处理，不设置隐含永久保存。法定/业务保留和删除请求冲突由组织指定责任人处理；legal_hold 必须有依据、范围、负责人及复核日期。系统不自行判断法律结论。

删除按 source_ref 传播到正文、附件、全文索引、向量索引、模型缓存、摘要与导出；保留最小删除审计，不在审计里重新保存被删除正文。备份恢复后重放删除/撤权清单，防止旧备份恢复已撤销可见性。未恢复授权索引和删除清单时，服务保持只恢复不开放读取。

席位失效、成员离职或同意状态变化时停止相应新增处理并收紧访问；历史处理依据和保留策略独立核对。撤销工作台身份后，队列命令、结果重放和媒体读取均重新检查 grant，不能依靠先前获得的连接 Token 继续操作。
