# 前后端基础开发环境

基础库由TASK-003 r1准备。TASK-006添加拍卖目录，TASK-007增加会话历史，TASK-008实现知识问答、只读Agent工作流、运行/SSE与引用，TASK-009增加表单、确认提交和中断恢复。使用方法见 [拍卖目录](auction-catalog.md)、[会话模块](conversations.md)、[知识问答与工作流](knowledge-workflow.md)、[表单与恢复](conversation-forms.md)；真实外部联调与完整观测仍待完成。

## Workspace

| 包 | 作用 |
| --- | --- |
| `@gard/web` | Vue、Vite、Vue Router、Pinia 和浏览器入口 |
| `@gard/api` | Fastify、后端开发入口及数据库/模型/观测 SDK |
| `@gard/contracts` | 前后端共用的 Zod schema 和 TypeScript 类型 |

Node 使用 24.18.0 或更高的 24.x；pnpm 固定为 10.34.9。pnpm 12 的二进制引导下载在当前网络环境不稳定，因此使用可正常下载的 10.x 稳定版本，不依赖全局默认版本。

TypeScript 固定 6.0.3，以满足当前 typescript-eslint 的 `<6.1.0` peer 范围。OpenTelemetry API 固定 1.9.0，以匹配当前 SDK 2.x 的 `<1.10.0` peer 范围。准确版本以各 package.json 和 pnpm-lock.yaml 为准，不单独升级这些有 peer 约束的库。

## 常用命令

在仓库根目录执行：

```powershell
pnpm install --frozen-lockfile
pnpm dev
```

如果终端没有 pnpm shim，可以用 `corepack pnpm` 替代 `pnpm`，无需修改全局 pnpm 版本。前端为 `http://127.0.0.1:5173`，API 为 `http://127.0.0.1:3001/health/live`。页面会通过 Vite 代理检查 API 连通性。

`pnpm dev` 先构建共享契约，再同时启动契约监听、API、独立 worker 热更新和 Vite。端口已启用严格检查，发生占用时不会悄悄切换到另一个端口。

```powershell
pnpm deps:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm format:check
pnpm test:e2e
```

`pnpm check` 顺序运行依赖导入、lint、类型检查、单元测试和生产构建。`deps:check` 仅加载 SDK，无需数据库、RAGFlow、Langfuse 或 DeepSeek 服务。

Playwright 使用 Chromium，在独立的 3101/5174 端口启动测试服务。新机器首次运行浏览器测试前执行 `pnpm exec playwright install chromium`。默认运行启动与代理冒烟检查。配置下述隔离数据库后，同一命令会再运行完整的单聊天框业务用例。

### 业务端到端验收

从仓库根目录在 PowerShell 执行。验收工具接受本机空的 `gard_e2e_` 数据库。它应用迁移、初始化真实 PostgreSQL 检查点、播种并分别启动 API 和 worker。模型和检索通过 3102 上的可控测试服务响应。用例覆盖表单续填、发送丢失后重发、后续问答失败与恢复、真实拍场推荐和重复确认回执。

```powershell
$testName = 'gard-e2e-' + (Get-Random)
$pgImage = (Get-Content -Raw infra/upstream-versions.json | ConvertFrom-Json).businessPostgres
docker run --rm --detach --name $testName --publish 127.0.0.1:55433:5432 --env POSTGRES_USER=gard_e2e --env POSTGRES_PASSWORD=fixture-only --env POSTGRES_DB=gard_e2e_chat $pgImage
if ($LASTEXITCODE -ne 0) { throw '无法启动验收数据库容器' }
try {
  $dbReady = $false
  for ($attempt = 0; $attempt -lt 30; $attempt++) {
    docker exec $testName pg_isready --quiet --host 127.0.0.1 --username gard_e2e --dbname gard_e2e_chat
    if ($LASTEXITCODE -eq 0) { $dbReady = $true; break }
    Start-Sleep -Seconds 1
  }
  if (!$dbReady) { throw '验收数据库未能就绪' }
  $env:GARD_E2E_DATABASE_URL = 'postgresql://gard_e2e:fixture-only@127.0.0.1:55433/gard_e2e_chat'
  pnpm test:e2e
  if ($LASTEXITCODE -ne 0) { throw '业务验收失败' }
} finally {
  Remove-Item Env:GARD_E2E_DATABASE_URL -ErrorAction SilentlyContinue
  docker stop $testName
}
```

生产构建输出在各包的 dist 下。分别使用 `pnpm --filter @gard/api start` 和 `pnpm --filter @gard/api start:worker` 启动 API 与 worker。Web 的 `preview` 仅用于检查静态构建，不提供开发代理；完整生产前后端代理将在容器部署阶段配置。

## 环境变量和数据

API 从仓库根 `.env` 读取配置，与执行命令时的工作目录无关。现有进程环境优先。`/health/live` 检查进程。`/health/ready` 检查业务数据库和关键字段、检查点数据库和表、会话设置以及模型配置。全部就绪返回 200，任一检查失败返回 503 并给出对应状态。模型检查仅校验配置，真实模型配额、RAGFlow 和 Langfuse 的连通性另行验证。

API 监听限制为loopback；当前只有本地匿名cookie归属校验，没有正式账号认证。Vite仅读取API_HOST/API_PORT/WEB_PORT配置代理，不向浏览器注入服务端API Key。写入要求WEB_ORIGIN与浏览器源一致，SESSION_SECRET至少32字符。API正常启动会启用后台运行扫描；仅领取到任务才执行模型和知识检索，buildApp测试默认禁用执行器。

Drizzle 管理目录、访客、会话、消息和工作流数据。`pnpm db:generate` 生成迁移，`pnpm db:migrate` 应用业务迁移，`pnpm db:seed` 按播种当天的北京时间导入演示目录，`pnpm db:checkpoints` 初始化 PostgresSaver 的 workflow schema。后面三条命令会写入指定的数据库。

## 安装行为

项目使用 npm 官方 registry，设置只作用于当前仓库。pnpm store 放在被忽略的 `.local/pnpm-store`。严格校验 peer dependencies，只允许 esbuild 的依赖安装脚本；不启用任意依赖脚本执行。

如果新机器下载超时，先确认网络代理。当前电脑安装时使用了系统已有的 loopback 代理，且只设置在安装进程中；没有将代理地址或任何凭据固化到项目或全局配置。

RAGFlow、PostgreSQL、Langfuse 服务本身仍由 Docker 配置管理，不是前端 npm 依赖；安装其客户端库不等于启动服务。Docker 部分继续参考 [本地启动手册](local-development.md)。
