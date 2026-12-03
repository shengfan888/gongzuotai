# 部署与恢复

本项目交付 Next.js 自托管应用、独立任务进程和 PostgreSQL 数据结构。开发演示使用 PGlite；生产采用独立 PostgreSQL。公开仓库不含真实服务器、域名账户、证书或业务数据，生产上线需另行配置和验收。

建议官网与工作台分开入口：官网 `www.example.com`，工作台 `work.example.com`，角色使用工作台内路径。`deploy/nginx/sfgj8888.conf` 已替换为 example.com/文档示例 IP，部署时按自己的域名及证书路径修改并检查配置。不要把该模板视为可直接上线的真实服务器配置。

## 环境边界

开发、验收和生产使用不同数据库、文件存储、短信渠道及密钥。`APP_MODE=demo` 的身份切换、合成项目和演示报价只用于隔离环境。`APP_MODE=live` 不建立演示数据；`APP_ENV=production` 关闭演示登录并要求独立密钥。

Next.js 应用和 worker 共享业务代码，worker 通过内部鉴权接口领取任务。长期报告生成在任务表中记录状态。单个本地 PGlite 数据目录只能由一个应用进程打开，worker 不直接再次打开它。生产 web 连接角色为 `shengfan_runtime`，迁移任务使用 `shengfan_owner`；运行角色没有超级用户、建库、建角色或绕过行级权限的属性。

## 容器准备

1. 准备支持 Docker Compose 的 Linux 主机、反向代理与 HTTPS、访问范围、服务负责人和告警渠道。
2. 保存 `.env.production`，文件不进入版本管理。至少配置以下变量；三个密码分别生成，推荐使用 48 字节随机值的十六进制形式，避免 URL 保留字符。

```dotenv
POSTGRES_PASSWORD=填写独立迁移数据库密码
RUNTIME_DATABASE_PASSWORD=填写至少32字符运行数据库密码
APP_SECRET=填写至少32字符应用密钥
WORKER_TOKEN=填写独立后台任务令牌
SMS_MODE=disabled
# 接入正式短信后再改为 http，并配置 URL、令牌及渠道侧签名模板。
# SMS_WEBHOOK_URL=
# SMS_WEBHOOK_TOKEN=
# S3_BUCKET=
# S3_REGION=
# S3_ENDPOINT=
# AWS_ACCESS_KEY_ID=
# AWS_SECRET_ACCESS_KEY=
APP_PORT=3000
```

3. 由部署负责人核验锁定的 Node、PostgreSQL 与基础镜像安全版本，并记录镜像摘要。Compose 的 PostgreSQL 18 镜像需要在实际发布时固定经过验证的摘要；仓库依赖使用 `package-lock.json`。
4. 构建应用，执行 `docker compose --env-file .env.production build`。Dockerfile 安装 Chromium、中文字体及同主版本的 PostgreSQL 客户端，供报告 PDF 与备份工具使用。
5. 执行 `docker compose --env-file .env.production up -d`。顺序为数据库健康、迁移和运行角色配置完成、web 健康、worker 启动。仅本机回环地址开放 3000 端口，由反向代理提供 HTTPS。web 与 worker 使用 `MIGRATIONS_MODE=external`，运行时不执行结构迁移。
6. 真实用户通过短信完成验证后，由部署负责人执行 `npm run operator:grant -- --user-id <已验证账户UUID>`，按该命令帮助配置运营或财务岗位；不能在生产开启演示身份。至少配置一名运营人员和另一名独立财务核验人员。

运营内容审核还需另一名独立审核人，通过 `npm run operator:grant -- --user-id <审核员已验证UUID> --role ops --cms-review` 显式授予 `cms.review`。内容作者不能审核自己保存的修订；审核通过之后仍需单独执行发布。更换岗位授权后原会话会撤销，人员需重新登录。

部署前使用 `docker compose --env-file .env.production config --quiet` 检查配置；不要输出展开后的完整配置到工单或聊天，因为其中可能包含密钥。应用必须能够读取 `/api/v1/health`，同时核验真实登录、权限、文件访问、必要业务写入及一份中文 PDF。只有健康接口通过不代表业务验收通过。

## 数据和文件

默认本地存储在持久卷 `/app/.data/storage`；正式使用 S3 时配置桶、区域、端点和仅限所需前缀的服务凭证。原始文件、公开副本和报告通过数据库记录授权。桶应保持私有，客户端通过应用受限下载入口读取。

备份包含数据库归档、附件和报告文件，以及每个文件的 SHA-256 清单。密钥、渠道密码和数据库密码不写入备份清单，应保存在独立受控密钥库。应用密钥关联手机号加密与检索，恢复时必须恢复对应版本的密钥。

## 创建备份

生产在配置了 `DATABASE_URL` 的维护环境运行：

```text
node --import tsx scripts/backup.ts --out /backups/shengfan-唯一编号
```

`pg_dump` 必须可用且主版本不低于源服务器。脚本保持 PostgreSQL 的可重复读事务，使用导出的快照生成数据库归档，并依据同一快照采集附件清单。归档使用 custom 格式，不包含数据库角色密码。目标目录必须为空；任何引用文件缺失均导致备份失败。

本机 PGlite 演练必须先停止 web 和 worker，再运行：

```text
node --import tsx scripts/backup.ts --out artifacts/backups/演练唯一编号 --offline
```

`--offline` 表示操作者已经停止全部访问该数据目录的进程。脚本还会拒绝默认本机地址仍可访问的情况；非默认端口应设置 `PORT` 或 `WORKER_URL`。PGlite 备份只用于相同依赖版本的本地恢复，生产迁移使用 PostgreSQL 正式工具。

## 恢复检查与隔离演练

默认操作仅检查数据库归档和所有附件的哈希，不写目标数据库：

```text
node --import tsx scripts/restore.ts --backup /backups/备份编号
```

执行恢复需明确指定 `--apply` 和一个全新的空目录。PostgreSQL 还需要 `RESTORE_DATABASE_URL` 指向与生产不同、没有业务表的隔离数据库。脚本不执行 `DROP` 或 `--clean`，不覆盖已有数据：

```text
node --import tsx scripts/restore.ts --backup /backups/备份编号 --apply --data-dir /restore-drills/唯一编号
```

恢复后逐表核对行数、核对所有附件哈希并写 `restore-receipt.json`。文件恢复到指定目录下的 `storage`，隔离验证时使用此目录并关闭 S3 配置；恢复到正式桶需由负责人在独立目标桶验证文件后切换。脚本不自动启动 worker，不重发通知、不执行付款，也不自动连接真实外部渠道。

恢复技术核对后，还需用不同角色验证项目版本、报价、文件权限和报告，再由负责人记录恢复用时与允许的数据丢失窗口。没有实际演练结果时，不把“脚本已交付”记录为“生产已可恢复”。

本机已于 2026-11-28（America/New_York）完成补齐版独立恢复演练：123 张表、9 个关联文件校验通过；恢复后核对结项状态、执行版本、冻结报告、财务字段隔离、匿名附件拒绝，并使用匹配密钥验证手机号检索。记录见 `artifacts/restore-completion-result.json`。PostgreSQL 容器与生产存储恢复仍需目标环境验证。

## 更新与回退

发布记录固定 Git 提交、镜像摘要、迁移清单、备份位置及负责人。先确认备份、完成兼容性迁移，再发布 web 和 worker，核验核心流程后逐步开放访问。迁移采用先增加兼容字段、再切换读写；破坏性清理另安排窗口。

回退首先停止新任务领取，切换上一份兼容应用镜像。已经发生的签署、付款、退款和接单记录保留；差错通过补偿业务记录修正。恢复数据库只用于经过核对的故障恢复，不用于抹除已发生交易。

参考实现依据：[PostgreSQL pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html)、[PostgreSQL pg_restore](https://www.postgresql.org/docs/current/app-pgrestore.html)、[PGlite 数据目录导出](https://pglite.dev/docs/api)。
