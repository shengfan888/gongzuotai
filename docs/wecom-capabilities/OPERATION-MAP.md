# 操作登记与开发映射

由 spec.json 和 sources.json 生成；不手工修改此表。共 24 个目标操作（14 查询、10 命令），不是官方全部接口数量，也不是已部署数量。相邻未纳入首版的官方功能见 完整四功能目录（企业内部核对资料，保存在本地交接包）。

所有操作当前均 design_only、模块默认关闭。query 进入 /v1/queries；command 进入 /v1/commands，包含只在本地安排同步的命令。D1/D2/D3 为开发批次。人员/任务表示可在相应 grant 下调用；仅任务表示禁止模型和普通人员直接提交。

表中“正文已核”只说明设计依据；每项仍须真实范围验收。“参数待核”必须补齐所列官方正文、错误语义与输入输出映射后才能启用对应适配。使用官方正文中确定的路径，不凭文档编号或本地操作名拼上游 URL。

## 日程

| operation | 用途 | 入口/阶段 | 权限 | 主体 | 依据与待办 |
|---|---|---|---|---|---|
| `wecom.calendar.calendars.create` | 创建私有日历 | command / D2 | wecom.calendar.write | 人员/任务 | 正文已核；[CAL-CREATE](https://developer.work.weixin.qq.com/document/path/93647) |
| `wecom.calendar.schedules.list` | 列出本应用日程 | query / D1 | wecom.calendar.read | 人员/任务 | 参数待核；[CAL-LIST](https://developer.work.weixin.qq.com/document/path/97723)、[CAL-OV](https://developer.work.weixin.qq.com/document/path/93624) |
| `wecom.calendar.schedules.get` | 读取日程详情 | query / D1 | wecom.calendar.read | 人员/任务 | 正文已核；[CAL-GET](https://developer.work.weixin.qq.com/document/path/97724) |
| `wecom.calendar.schedules.create` | 创建单次日程 | command / D2 | wecom.calendar.write | 人员/任务 | 正文已核；[CAL-SCHEDULE](https://developer.work.weixin.qq.com/document/path/93648)、[CAL-OV](https://developer.work.weixin.qq.com/document/path/93624) |
| `wecom.calendar.schedules.update` | 更新单次日程 | command / D2 | wecom.calendar.write | 人员/任务 | 参数待核；[CAL-UPDATE](https://developer.work.weixin.qq.com/document/path/97720)、[CAL-OV](https://developer.work.weixin.qq.com/document/path/93624) |
| `wecom.calendar.schedules.cancel` | 取消日程 | command / D2 | wecom.calendar.write | 人员/任务 | 参数待核；[CAL-CANCEL](https://developer.work.weixin.qq.com/document/path/97725)、[CAL-OV](https://developer.work.weixin.qq.com/document/path/93624) |

## 会话存档

| operation | 用途 | 入口/阶段 | 权限 | 主体 | 依据与待办 |
|---|---|---|---|---|---|
| `wecom.archive.status.get` | 查看采集状态 | query / D1 | wecom.archive.metadata | 人员/任务 | 正文已核；[ARC-SDK](https://developer.work.weixin.qq.com/document/path/91774)、[ARC-FAQ](https://developer.work.weixin.qq.com/document/path/91552) |
| `wecom.archive.members.list` | 查询开启成员 | query / D1 | wecom.archive.metadata | 人员/任务 | 正文已核；[ARC-MEMBERS](https://developer.work.weixin.qq.com/document/path/91614) |
| `wecom.archive.messages.search` | 受权搜索存档 | query / D3 | wecom.archive.read | 人员/任务 | 正文已核；[ARC-SDK](https://developer.work.weixin.qq.com/document/path/91774)、[ARC-CONSENT](https://developer.work.weixin.qq.com/document/path/91782) |
| `wecom.archive.messages.get` | 读取单条存档 | query / D3 | wecom.archive.read | 人员/任务 | 正文已核；[ARC-SDK](https://developer.work.weixin.qq.com/document/path/91774)、[ARC-CONSENT](https://developer.work.weixin.qq.com/document/path/91782) |
| `wecom.archive.media.get` | 读取媒体元数据 | query / D3 | wecom.archive.media | 人员/任务 | 正文已核；[ARC-SDK](https://developer.work.weixin.qq.com/document/path/91774)、[ARC-FAQ](https://developer.work.weixin.qq.com/document/path/91552) |
| `wecom.archive.sync.request` | 调度存档采集 | command / D1 | wecom.archive.sync | 仅任务 | 正文已核；[ARC-SDK](https://developer.work.weixin.qq.com/document/path/91774)、[ARC-FAQ](https://developer.work.weixin.qq.com/document/path/91552) |

## 微信客服

| operation | 用途 | 入口/阶段 | 权限 | 主体 | 依据与待办 |
|---|---|---|---|---|---|
| `wecom.customer_service.accounts.list` | 查询客服账号 | query / D1 | wecom.customer_service.read | 人员/任务 | 参数待核；[KF-ACCOUNTS](https://developer.work.weixin.qq.com/document/path/94661)、[KF-OV](https://developer.work.weixin.qq.com/document/path/94638) |
| `wecom.customer_service.conversations.get` | 查询会话状态 | query / D1 | wecom.customer_service.read | 人员/任务 | 参数待核；[KF-ASSIGN](https://developer.work.weixin.qq.com/document/path/94669)、[KF-OV](https://developer.work.weixin.qq.com/document/path/94638) |
| `wecom.customer_service.messages.list` | 读取会话消息列表 | query / D1 | wecom.customer_service.read | 人员/任务 | 正文已核；[KF-SYNC](https://developer.work.weixin.qq.com/document/path/94670) |
| `wecom.customer_service.messages.get` | 读取单条客服消息 | query / D1 | wecom.customer_service.read | 人员/任务 | 正文已核；[KF-SYNC](https://developer.work.weixin.qq.com/document/path/94670) |
| `wecom.customer_service.messages.send` | 发送普通回复 | command / D2 | wecom.customer_service.send | 人员/任务 | 正文已核；[KF-SEND](https://developer.work.weixin.qq.com/document/path/94677)、[KF-SYNC](https://developer.work.weixin.qq.com/document/path/94670) |
| `wecom.customer_service.conversations.assign` | 转交人工接待 | command / D2 | wecom.customer_service.assign | 人员/任务 | 参数待核；[KF-ASSIGN](https://developer.work.weixin.qq.com/document/path/94669)、[KF-OV](https://developer.work.weixin.qq.com/document/path/94638) |
| `wecom.customer_service.events.reply` | 发送事件响应 | command / D2 | wecom.customer_service.send | 仅任务 | 正文已核；[KF-EVENT](https://developer.work.weixin.qq.com/document/path/95122) |
| `wecom.customer_service.sync.request` | 调度客服同步 | command / D1 | wecom.customer_service.sync | 仅任务 | 正文已核；[KF-SYNC](https://developer.work.weixin.qq.com/document/path/94670) |

## 审批查询

| operation | 用途 | 入口/阶段 | 权限 | 主体 | 依据与待办 |
|---|---|---|---|---|---|
| `wecom.approval.templates.get` | 查询审批模板 | query / D1 | wecom.approval.read | 人员/任务 | 参数待核；[AP-TEMPLATE](https://developer.work.weixin.qq.com/document/path/91982) |
| `wecom.approval.records.list` | 查询审批单列表 | query / D1 | wecom.approval.read | 人员/任务 | 正文已核；[AP-LIST](https://developer.work.weixin.qq.com/document/path/91816) |
| `wecom.approval.records.get` | 读取审批详情 | query / D1 | wecom.approval.read | 人员/任务 | 正文已核；[AP-GET](https://developer.work.weixin.qq.com/document/path/91983) |
| `wecom.approval.sync.request` | 调度审批同步 | command / D1 | wecom.approval.sync | 仅任务 | 正文已核；[AP-LIST](https://developer.work.weixin.qq.com/document/path/91816)、[AP-GET](https://developer.work.weixin.qq.com/document/path/91983) |

## 共享 HTTP 入口与内部依赖

除以上操作，capabilities、operations、events、media、callback、health 入口由 core 提供。各业务数据投影、回调消费者、Token 获取、素材上传下载、同意状态补采属于内部依赖，不自动成为公开的通用 API。请求只能调用登记 operation。

素材发送必须先有本服务登记且通过权限/扫描的 media_ref；初版由受控工作台素材适配器或采集器导入。尚无公开任意文件上传、任意 URL 下载、客服账号创建或审批发起入口。补齐内部依赖的官方参数与实际授权同样属于上线门槛，不能只验主操作。

输入输出 Schema、10 类事件及 24 项数值策略见 [spec](contracts/spec.json)；HTTP 结构见 [OpenAPI](contracts/openapi.json)；运行验收见 [验收矩阵](ACCEPTANCE.md)。
