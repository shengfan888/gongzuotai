# 资源离线草稿、本地 PDF OCR 与真实扫描

此补充保持原命令接口兼容。`026_asset_scanning.sql` 添加扫描状态和队列；不把文件格式检查当作病毒扫描。

## 普通资源草稿

`SupplierDraftForm.offlineDraft` 接收 `{accountId,supplierId,resourceId?,category,schema}`。仅资源新建/编辑传入，主体申请和 OCR 确认不传入。`resources-draft-cache.ts` 以该完整身份及 schema 为键，保存服务器基线修订号、24 小时 TTL 和经过当前字段白名单过滤的值。一次缓存上限 24 KB，单字段 1,000 字。

允许普通名称、城市、内置资源规格及非敏感自定义数值/枚举；自由说明、地址、主体、联系人、资质、证件、健康、附件和财务字段一律不缓存。明显号码、邮件及敏感标识值也排除。缓存不是服务端记录，也不包含文件或登录凭证。

恢复操作调用表单的 `setValues` 与当前输入引用，不修改 DOM 假装恢复。缓存基线修订或 schema 与服务器不同，初始不选任何字段；用户逐项比较本机/服务器值，选择后合并到当前服务器基线。其他字段使用服务器值。恢复结果停留在输入框，明确点击保存才提交；之后若再次发生版本变化，原版本冲突门禁仍会拦截。

新建旧缓存先删除原记录，只将有明确账户、供应商和类别、未过期且通过过滤的值迁移为待逐字段核对记录。`session` 未绑定缓存直接移除。页面读取及实际恢复都检查 TTL；保存成功、关闭暂存或主动清除时移除相应缓存。禁用 localStorage / 配额不足不阻断当前页面输入与服务端保存，并显示降级说明。

## 本机 PDF 识别

原 `supplier.recognition.*` 命令支持私密非项目 `identity` 图片和 PDF，所有申请、重试、确认及 worker 执行再次检查源文件和权限。PDF 必须完成既有人工资料复核；启用 ClamAV 时源文件还必须 clean。银行、健康、项目材料不能因此扩权进入该流程。

| 配置 | 行为 |
|---|---|
| `OCR_MODE=wasm` | 使用已安装 tesseract.js 和本机模型；既有 `tesseract` 可选模式保留 |
| `OCR_LANG_PATH` / `OCR_LANGUAGES` | 本机 gzip 模型目录，默认 assets/ocr；默认 chi_sim+eng，不使用远端语言包 |
| `PDFINFO_BINARY` | 可选 pdfinfo 可执行文件路径，默认从 PATH 查找 |
| `PDFTOPPM_BINARY` | 可选 pdftoppm 可执行文件路径，默认从 PATH 查找 |

Docker runtime 安装 `poppler-utils`。原生部署缺 Poppler 时 `supplierRecognitionCapability.pdf.available=false`；PDF 请求明确 disabled，图片仍可识别。不将当前 Windows 打包版本的工具路径硬编码到产品。

限额：PDF 10 MB、最多 3 页、必须未加密；pdfinfo 最多 5 秒，转图最多 25 秒、长边 2,000 像素，单页输出 10 MB、合计 24 MB。单页 OCR 的本机子进程（含引擎初始化）最多 45 秒，PDF 整体最多 90 秒。使用随机私有临时目录与只读入文件名，不执行 shell；finally 只清理已校验的任务目录。原件仍按受限存储策略保留，不进入浏览器草稿或远程 OCR。

候选新增 `source_page`，多页同字段出现不同值时附 `alternatives[]`（同样带页码/片段）。仅 actual OCR 标签提取三项建议，全部 unconfirmed；无结果为 no_text。确认仍是供应商 manage 岗本人逐字段写入主体草稿，记录原件/hash/来源页、确认值及版本，不自动送审。

## ClamAV 扫描

| 配置 | 行为 |
|---|---|
| `ASSET_SCAN_MODE=disabled` | 默认。明确显示未配置扫描，仅保留格式检查；不生成 clean 结果 |
| `ASSET_SCAN_MODE=clamav` | 新完成上传事务入队、文件隔离；worker 同时为历史 active 文件补排队 |
| `CLAMAV_DRIVER=clamscan` | 默认直接本机执行。也支持 clamdscan，由配置好的本机/受控 daemon 扫描 |
| `CLAMAV_BINARY` | 可执行文件路径，默认使用 driver 名称 |
| `CLAMAV_DATABASE` | clamscan 可选本地病毒定义库目录；能力探测和扫描均传 --database；clamdscan 使用 daemon 配置 |

`assetScanCapability()` 只在命令可执行且显示已加载定义库版本时报告 available；真实单文件仍以作业结果为准。扫描器缺失、库缺失、退出 2、超时均保持隔离，不伪造通过。默认不自动下载病毒库。

`completeUploadIntent` 的同一事务设置 upload_completed 并 `queueAssetScan`；生成的资源图片副本也入队。`processAssetScans(db,limit=3)` 执行：历史回填、抢占/超时回收、文件扫描、结果持久化。worker 运行于 OCR 前。自动失败最多连续 3 次，间隔 5 分钟；任务中断 5 分钟后可回收。授权用户可显式重试并重置失败计数。

每份文件先扫描原件存储键，再扫描不同的展示/缩略图键；记录各自 SHA-256、大小和实际结果。原件与上传记录核对，编辑副本还验证原件来源 hash。扫描最大单文件 20 MB，直接 clamscan 限制压缩展开 64 MB、2,000 个条目、12 层，单次命令 60 秒；超限作为风险隔离，不当作 clean。输入保存在私有随机临时目录，成功/失败均清理。

状态与格式复核独立：`malware_scan_status=not_configured/pending/running/clean/infected/failed/disabled`；只有 clean 才恢复扫描前格式状态，PDF 不因此自动成为已复核材料。`assertAssetScanReady` 回溯源附件：源原件未 clean/感染时副本也不可提供；已启用扫描的历史文件不能凭原 ready 状态绕过。

检测感染后，相关原件键/副本立即 revoked + rejected + infected，下载/公开引用阻断。数据库 trigger 保证感染不可被人工 review 或普通状态更新解锁；替换必须重新上传新文件。作业审计仅记录必要对象和结果，不传播原文材料。

| 命令/导出 | 合同 |
|---|---|
| `asset.scan.status` | `{id}`，返回 id/asset_id、malware_scan_status、scan_status、malware_scanned_at、notice |
| `asset.scan.retry` | `{id}`，仅本人或相应用途审核岗位；感染、撤回和未配置扫描均不能重新启用 |
| `handleAssetScanning` | 根命令派发器调用上述动作 |
| `assertAssetScanReviewAllowed(db,asset)` | 根 asset.review 批准前调用，不能人工绕过待扫、失败或感染 |
| `processAssetScans` / `assetScanCapability` | worker / capability 接口；开启扫描前配置真实引擎和定义库 |

本领域 4 项定向检查通过：离线隔离/恢复/TTL/旧缓存、扫描返回码与超时、队列原件覆盖及感染不可解锁、真实本机 Poppler+WASM 合成 PDF 识别和权限撤回。扫描队列检查使用受控测试适配器；真实 ClamAV 二进制及定义库验证由主部署流程另记，不能将适配测试写成真实病毒扫描验收。物理手机存储策略、相机和麦克风仍需真实设备验证。
