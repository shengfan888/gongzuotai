# 客户与供应商门户内容 API

本批只补齐后台内容分流。两套首页、受众编辑控件和导航仍为 `deferred pending user resume`，见 [2026-12-02 变更记录](CHANGESET-2026-12-02.md)。后台字段或接口可用不表示页面已经完成；本功能不产生资源、客源、收入、预订或其他业务数据。

## 内容受众与修订

迁移 `034_cms_audience.sql` 在 `cms_revisions` 增加 `audience`：

| 值 | 含义 |
|---|---|
| `all` | 两种公开入口均可展示；历史修订与未指定受众的新条目默认使用此值 |
| `customer` | 客户入口公开文案 |
| `supplier` | 供应商入口公开文案 |

只有 `home_notice`、`service_claim`、`service_scope`、`help` 可指定专属受众。业务场景、资源类别、需求 schema、方案模板、服务时段、投诉信息、内部值班等全局配置必须为 `all`，避免同一业务规则因首页入口而改变。服务端保存校验和数据库插入约束均检查这一边界。

原有 `cms.save` 在 [CMS 命令契约](API-cms.md) 基础上增加可选 `audience`。新条目不传时为 `all`；编辑旧条目不传时，继承该条目**最新修订**的受众，即使最新修订尚未发布。不会因为老客户端不认识新字段，就把供应商内容改成全站可见。传入非法值、`null` 或给全局配置设置专属受众均被拒绝。

受众属于不可变的修订内容。变更受众必须保存新草稿，重新提交、由指定的独立审核人批准，再由有发布权限的岗位发布。保存或审核不会即时改变当前公开版本。回滚到曾发布的有效历史版本时，其历史受众一起恢复；撤回、复审到期和证据失效仍使内容停止公开。不能直接更新既有修订的受众。

同一个 CMS 条目仍只有一个当前公开版本。需要客户版和供应商版同时存在时，应使用不同 slug 的条目，例如 `customer-service-intro` 与 `supplier-service-intro`；不要通过轮流发布同一条目的两个受众版本模拟两份同时生效的内容。

`cms.edit`、`cms.review`、`cms.publish` 的现有权限划分和禁止作者自审规则不变。受众不是权限：选择供应商入口不会注册供应商、变更账户角色、创建项目成员，或允许读取他方订单、资源草稿和经营数据。

## 公开读取

已接入 `GET /api/v1/portal/content`，默认 `audience=customer`。路由负责参数解析及统一错误响应；领域函数如下：

```ts
readPortalContent(
  db: Sql,
  audience: 'customer' | 'supplier',
  request: Pick<ListRequest, 'limit' | 'cursor' | 'filters'> = {}
): Promise<{
  audience: 'customer' | 'supplier';
  items: Record<string, unknown>[];
  page: ListPage;
}>
```

`audience` 单独作为入口参数传入，只接受 `customer` / `supplier`；不能传 `all`，也不能在通用 `filters` 中覆盖它。路由若需要缺省值，应显式采用 `customer`。领域函数会再次检查入参。

| 参数 | 规则 |
|---|---|
| `audience` | `customer` 返回 `all + customer`；`supplier` 返回 `all + supplier` |
| `limit` | 默认 20，整数，范围 1–100 |
| `cursor` | 使用前一页 `page.next_cursor`；受众、筛选或有效读取关系变化后不能复用旧游标 |
| `filters.q` | 标题关键词，最长 200 字符 |
| `filters.id` | 精确定位一个 CMS 条目 UUID；仍受公开状态和受众限制 |
| `filters.content_type` | 只接受上述四种门户文案类型 |

其他筛选字段被拒绝。本接口没有项目范围参数，不接受任意 SQL、内部字段、全局配置类型或权限覆盖项。根路由如果复用 `parseListRequest`，调用时只传 `{limit, cursor, filters}`，不要把 `entity` 或 `project_id` 附加到严格请求对象。

返回的 `items` 是四类有效公开文案的合并分页列表：

```json
{
  "audience": "supplier",
  "items": [
    {
      "id": "CMS条目UUID",
      "slug": "supplier-service-intro",
      "content_type": "service_scope",
      "revision_id": "当前公开修订UUID",
      "audience": "supplier",
      "title": "合作服务说明",
      "claim_text": "资源资料经核对后参与实际业务对接。",
      "version_no": 1,
      "published_at": "ISO日期时间",
      "review_due": "ISO日期时间",
      "is_demo": true,
      "structured_data": {}
    }
  ],
  "page": {
    "total": 1,
    "limit": 20,
    "has_more": false,
    "next_cursor": null,
    "start": 1,
    "end": 1
  }
}
```

示例仅说明字段，不是预置业务内容。公开 DTO 不返回证据文件引用、作者、审核人或审核备注。当前门户文案不接受非空结构配置，因此该接口的 `structured_data` 为 `{}`。

数量在受众、有效公开状态和筛选条件处理后计算，再取当前页；不会先读客户页再在浏览器删除供应商条目。游标使用既有分页实现，绑定 SQL 与受众参数，不能把客户游标用于供应商入口。排序沿用公开内容发布时间与稳定标识，不承诺跨发布变更的数据快照。

## 与现有 workspace 和列表 API 的关系

`readCms(db, actor)` 的 `cms_public` 默认采用客户入口规则，即 `all + customer`；即使当前登录身份为供应商，也不自动改变默认值。供应商首页后续应明确调用新入口。现有工作台和 `/api/v1/lists/cms_public` 保持这一缺省语义，避免老客户端继续得到混杂文案。

运营管理读模型 `cms_entries.versions`、`cms_review_queue`、`cms_versions` 中的修订增加 `audience`，仍保留原有运营读取边界，并可维护所有受众；命令的独立编辑、审核、发布权限不变。普通账户不能借新公开接口读取管理数组。

两个公开读函数复用同一份有效公开 SQL。`readCms` 继续保留既有可公开全局配置的读取，排除内部值班；新接口进一步限定四种门户文案。全局配置的实际业务消费者不随入口分流。

本批未改 `paging.ts`、列表注册表或通用筛选白名单。`audience` / `content_type` 是本门户函数的参数处理，不能据此宣称通用 `/lists/cms_public` 已支持相同筛选。需要增加通用列表筛选时，应单独接线并保持默认客户范围，不能用筛选参数扩大到供应商内容。

## 发布与真实边界

仍沿用当前 CMS 证据规则：数值承诺由服务端识别，live 提交、审核和发布要求真实、已批准、获授权且有效的声明凭据；读取时继续校验有效状态。live 不公开演示条目，回滚也不能恢复过期或不合要求的版本。受众字段不豁免证据、独立审核、复审期限或演示限制。

供应商首页可以说明已有的资源登记、询价、履约与结算能力，不能由“供应商受众”推导为保证客源、固定收入、自动成交、真实库存或已开通外部渠道。公开内容仍不能携带完整手机号、受限身份材料、采购底价或他方经营资料。审核者仍须对事实和证据负责，代码检查不代替商业事实确认。

## 接线与验证记录

1. 在读取或写入受众前执行新增迁移；既有修订自动保持 `all`，不原地修改旧迁移。
2. 根路由已接 `GET /api/v1/portal/content`，明确客户/供应商参数和 `{items,page}` 响应，并在独立 3101 端口完成 HTTP 验证；前端保持暂缓。
3. 定向检查文件为 `tests/cms-audience.test.ts`，覆盖受众隔离、准确分页及游标、老客户端继承最新受众、独立审核、发布/回滚/撤回、全局配置限制、修订不可变、过期/证据/演示规则。必要回归仅为既有 `tests/cms.test.ts`。
4. CMS 专项执行 `npx tsx --test --test-concurrency=1 tests/cms-audience.test.ts tests/cms.test.ts`，3 项通过，只使用内存测试数据库。整批生产构建及独立端口 HTTP 接线也已通过，见 [本批变更记录](CHANGESET-2026-12-02.md)；未运行全套业务回归或两套首页浏览器验收，前端仍暂停。
