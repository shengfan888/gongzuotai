<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# 晟帆国旅项目协作规则

## 前端阶段与用户取向

当前处于测试联调阶段。任何前端任务先读 `DESIGN.md` 与 `docs/FRONTEND-TESTING.md`，把操作效率、清楚分区和快速联调作为默认落点。官网、登录注册和全部工作台统一执行，后续新增页面也必须遵守。

用户已明确要求：业务分区有明显边框、标题及底色；按钮具有清晰形状、文字、主次、禁用原因和操作反馈；输入框与表格清楚；长页面有页内分区导航；移动端能完成主要操作。此产品取向优先于早期品牌精修方案及 skill 的审美限制。品牌精修、装饰动效、高保真打磨与逐像素校准后置，直到用户明确调整阶段。

## 实现方式

- 优先使用并改进共享组件、布局和统一样式，避免逐页重写或复制同类控件。
- 保留当前业务链路和数据契约，按实际问题选择最小有效改动；样式调整不扩展成无关业务重构。
- 明确加载、空内容、失败、权限不足和未同步状态。成功提示依赖真实回执，失败保留输入并给出下一步。
- 使用实际角色与符合前置状态的合成资料联调。不得绕过权限、业务状态、审计、素材授权或真实服务边界；不得把模拟回执写成真实付款、签署、扫描、送达或预订。

## 验证纪律

- 先界定本次改动路径、受影响共享组件和直接关联，再选择验证范围。
- UI 改动默认做本批次一次构建，加代表性的桌面/手机视口人工浏览与关键交互。共享组件选择能覆盖受影响页面类型的代表路径。
- 不因普通 UI 调整运行整套业务回归、逐页重复测试或反复像素校准。只有具体失败、新的逻辑风险或尚未解决的关联问题，才增加相应定向检查。
- 构建通过且代表交互通过后结束该批验证；如后续又发生相关修改，检查对应受影响路径。缺少可用浏览条件时如实记录，不把构建或静态检查称为已完成人工浏览。
- 文档变更不运行应用测试。遵守用户对任务范围和验证方式的明确要求，并在交付说明中简短记录改动、实际验证与未验证边界。

详细步骤见 `docs/FRONTEND-TESTING.md`。保留上方由 Next.js 管理的自动生成规则块。
