# 资源分类导航、筛选与快速选择：后端契约

本批仅完成后端。官网分类导航、供应商目录快速分类和方案加入资源时的分类入口均暂缓前端工程，不表示这些界面已改造。既有 11 个分类、CMS 生效分类、列表筛选、游标分页和 ID 定位继续复用。

## 分类与计数

`readResourceCatalog(db:Sql, actor:Actor|null, filters:ListFilters={})` 由 `GET /api/v1/resources/catalog` 调用。筛选参数与已有列表一致，使用 `filters` JSON；路由可复用 `parseListRequest(searchParams).filters`。本服务不接受分页游标，也不遍历资源分页来凑计数。

示例：

```text
GET /api/v1/resources/catalog?filters={"view":"public","category":"venue","city":"北京"}
```

实际请求应使用 URLSearchParams 编码 JSON。响应仍由统一 API 包装为 `data`。

```json
{
  "view": "public",
  "selection_mode": "inquiry_only",
  "total": 12,
  "selectable_total": 12,
  "categories": [
    {"code":"venue","label":"会议及活动场地","count":12,"selectable_count":12,"active":true,"schema_version":1,"is_special":false}
  ],
  "cities": [
    {"value":"北京","label":"北京","count":12,"selectable_count":12}
  ],
  "city_facets": {"limit":200,"truncated":false},
  "facet_semantics": "exclude_own_filter",
  "filter_capabilities": {
    "supported":["view","q","category","city","status","status_in","status_not_in","id","id_in","min_capacity","include_unknown","saved_only"],
    "statuses":["published"],
    "category_source":"effective_resource_categories",
    "city_match":"exact"
  },
  "quick_select": {
    "endpoint":"/api/v1/lists/resources",
    "filters":{"view":"public"},
    "single_id":"id",
    "multiple_ids":"id_in",
    "id_in_limit":100
  },
  "applied_filters":{"view":"public","category":"venue","city":"北京"}
}
```

这里的 12 是契约示例数，不是运行数据。`total` 是全部当前筛选命中的资源数；`selectable_total` 是其中仍可作为询价备选的数量，不是已核实库存或可直接下单数量。

分类计数保留其他筛选、忽略当前 `category`；城市计数保留其他筛选、忽略当前 `city`。例如选了北京和场地，分类导航显示北京其他类别的数量，城市导航显示各城市场地的数量。`q`、状态、收藏和 ID 限定仍生效。类别选项来自 `effectiveResourceCategories`：11 个内置分类加审核发布且未过期的 CMS 配置，未发布的 CMS 草稿不进入导航。

分类返回全部生效类别，零命中仍显示 0；管理视图另外显示当前有权维护的已停用类别及其计数，`active=false`。城市返回最多 200 项，优先包含当前选中城市，再按计数选择；存在更多值时明确 `truncated=true`，不能把缺席城市当作零资源，可用精确城市筛选继续查询。

分类和城市计数由同一个已授权 SQL 关系聚合。公共查询为固定 3 次 SQL，登录查询通常 4 次（包含当前供应商授权查询），与资源页数无关。不会把全部资源传到应用层后统计。

## 公共目录与管理视图

| 视图 | 使用范围与返回内容 |
|---|---|
| `view=public` | 任何访问者均只读已发布资源的已批准快照；运营或供应商显式选择此视图也得到公共 DTO |
| `view=management` | 需要登录；运营可维护全部资源，其余账户仅访问当前有效供应商成员授权覆盖的资源，不混入其他供应商的公开资源 |
| 未指定 view | 运营、供应商工作身份或具备有效供应商成员授权的账户使用 management；其他账户与匿名访问者使用 public |

公共资源同时要求：资源状态 published、所绑定快照属于该资源且 approved、快照证明未过期、供应商合作状态 active、快照分类仍在生效字典中。暂停、归档、未发布、失效证明、暂停供应商和已撤回自定义类别不计入公共候选。公开文本、城市、分类和容量筛选都使用同一公开快照，新的私密草稿不能影响公开计数或搜索。

公共 DTO 不返回 `draft`、`supplier_id`、内部采购价格、私有联系人或审核意见。`published_revision_id` 保留给方案来源版本绑定。管理 DTO 继续返回既有本方资料及按岗位允许的数据，新增 `selectable` 与 `booking_mode=inquiry_only|unavailable`；状态为暂停/归档的记录可维护，但不会被标成可选。

当前管理类别与已发布类别可能不同：管理计数描述当前草稿分类，公共计数描述已批准快照分类。两者分别与各自列表一致。改变 view、筛选或权限后应从列表第一页重新读取，不复用另一范围的游标。

## 现有筛选与快速定位

`GET /api/v1/lists/resources` 继续提供记录与游标分页。本批没有新增重复的资源选择或批量定位命令。

| 字段 | 语义 |
|---|---|
| q | 当前视图的名称、说明、城市关键词；通配符字符按普通文本处理 |
| category / city | 当前视图的精确分类 / 城市 |
| status / status_in / status_not_in | 状态或逗号分隔的状态范围；公共关系本身只包含 published |
| min_capacity / include_unknown | 最小容量，默认保留容量未知项；include_unknown=false 排除未知 |
| saved_only | 仅当前账号已收藏资源；匿名请求没有收藏命中 |
| id | 定位单项授权资源，适用于旧记录或深链接，不依赖首屏 |
| id_in | 逗号分隔的 ID，最多 100 项；沿用列表排序，调用方按 id 对应已选内容 |
| supplier_id | 仅 management 可用，仍与现有成员授权取交集，不能扩大访问范围 |

同一套 `resourceFilterClauses` 同时供列表分页与导航聚合使用。ID 定位仍应用公开资格或管理授权，不会绕过暂停/归档、过期、其他方资料或成员撤销。

## 方案推荐的直接关联修复

`planning.recommend {project_id,category?}` 保留现有项目编辑权限和规则解释，改用 `readResourceCandidates`。先按生效公开关系、指定类别及项目城市筛选，再获取最多 100 项候选；城市比对保留原规则的末尾“市”字归一化。容量可覆盖计划人数的候选优先，随后按公开更新时间及 ID 选择。推荐内容仍按既有规则排序，不承诺自动报价或预订。

响应新增：

```json
{
  "candidate_scope": {
    "view":"public",
    "category":"gift",
    "city":"北京",
    "city_match":"normalized_city_suffix",
    "filtered_total":105,
    "returned":100,
    "limit":100,
    "truncated":true
  }
}
```

推荐项保留 `source_revision`，另给 `source_revision_id` 对应公开修订 ID。`filtered_total` 是类别/城市筛选后的完整候选数，`truncated` 明确是否超出本次比较上限；不会再把默认首 20 条当成全部资源。`excluded` 只解释本次候选中未通过规则的项，不代表全目录排除清单。方案保存、发布及交易命令继续独立校验当前版本和业务状态。

## 前端暂缓清单

- 公共目录：复用现有 category/city 筛选，后续接上述计数作为分类导航。
- 供应商资源管理：后续增加明显的快速分类入口，使用 management 范围，不从当前页推算总数。
- 方案资源加入与同类替换：后续接生效分类导航，保持 public 范围并通过现有 id/id_in 定位候选。
- 分页、操作反馈和布局调整仍按用户要求暂缓；本批没有修改组件、公开页面或设计样式。

## 验证

`tests/resource-catalog.test.ts` 两项内存数据库场景通过，使用独立 DATA_DIR：公共快照/草稿差异、各身份公开 DTO、分类与城市计数、其他供应商数量隔离、暂停/归档/过期、供应商暂停、CMS 草稿/独立审核发布/撤回、成员撤销、跨首屏的快速定位，以及 105 项同类候选的明确 100 项截断。统计测试同时确认查询次数不随分页数量增加。

资源专项检查未启动默认端口、未迁移根数据库、未进行浏览器验收。后端路由已接入，并完成整批构建及独立 3101 端口 HTTP 检查；实际结果见 [本批变更记录](CHANGESET-2026-12-02.md)。当前 3000 端口仍运行冻结的旧版，未切入新后台。
