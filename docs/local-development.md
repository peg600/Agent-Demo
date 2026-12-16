# 嘉德客服本地开发与启动手册

> **TASK-040 后的日常环境**　使用 [Python 启停手册](../backend/README.md)。以下记录供原 Node 版本及共享基础设施查阅，切勿同时启动旧 app 或向原库发布。

本手册从项目根目录 `G:\Agent-Demo` 使用 PowerShell 7。隔离 PostgreSQL 与 Chromium 的预约流程已验证，RAGFlow 的本地向量与中文检索已在临时数据集通过。本机日常环境已通过真实 DeepSeek、RAGFlow 与拍品 ES 联调。当前启动和发布步骤见 [TASK-032](#task-032-版本发布与在线检索)。早期阶段的机器状态按当时记录保留。前后端依赖见 [开发环境](development-toolchain.md)，工作流配置及初始化见 [知识问答模块](knowledge-workflow.md)。

## 机器与资源安排

### 2026-12-04 工作区运行条件（TASK-010 r2）

以下状态按本机文件、配置项是否有值及工具输出核对。密钥有效性、服务端数据和账户权限需在联调时确认。

| 环节 | 当前状态及作用 | 获取、配置与检查 |
| --- | --- | --- |
| 开发工具 | Node 24.18.0、项目依赖目录和主机上的 pnpm 10.34.9 已就位。首次在隔离环境启动 Corepack 曾因无法访问 npm registry 失败。 | 新工作区使用项目固定版本，运行 `pnpm install --frozen-lockfile` 安装依赖。前后端入口是 `pnpm dev`。 |
| 本地数据库 | 根 `.env` 已填 `DATABASE_URL`、`CHECKPOINT_DATABASE_URL`、`SESSION_SECRET`。PostgreSQL 保存会话、拍场、预约及恢复检查点。检查时 Docker Desktop Linux 引擎连接失败，无法判断容器和库内初始化状态。 | 启动 Docker Desktop 的 Linux 引擎，用 `docker info` 确认服务端可达。运行 `docker compose up -d --wait postgres`，确认连接指向本地演示库后执行 `pnpm db:migrate`、`pnpm db:checkpoints`、`pnpm db:seed`。已有本地环境文件可继续使用。 |
| 对话模型 | Agent 需要根 `.env` 中的 `DEEPSEEK_API_KEY`。默认模型为 `deepseek-flash`。 | 在 DeepSeek 平台生成 Key，填入服务端环境并重启 API。用虚构用例验证响应能按 Schema 输出。 |
| 知识检索 | Compose 内置 NVIDIA GPU 向量服务，首次启动自动下载 `Qwen/Qwen3-Embedding-0.6B`。Agent 仍需根 `.env` 中的 `RAGFLOW_API_KEY`、`RAGFLOW_DATASET_IDS`。 | 在 RAGFlow 选择内置向量模型，创建数据集并解析 `knowledge/demo-consultation.md`，把 API token 和数据集 ID 填回根 `.env`。需要用 RAGFlow 自己聊天时，在其 Model providers 配置 DeepSeek Chat。 |
| 引用来源 | 默认的 `knowledge/sources.local.json` 尚不存在。API 使用它核验检索片段的知识库、文档、版本和有效期。 | 从 `knowledge/sources.example.json` 复制本地文件，用 RAGFlow 实际返回的 dataset ID 和 document ID 建立映射，核对版本、有效期后设 `approved: true`。若使用其他路径，设置 `KNOWLEDGE_SOURCES_PATH`。 |
| Langfuse | 2026-12-06 已在本机部署 4.86.0，本地项目 ID 为 `gard-customer-agent`。 | 本机访问 `http://127.0.0.1:3000`。凭据保存在本地环境文件，启动方式见下文。 |

校验评测数据、运行本地替身测试可以独立于以上外部服务。使用固定检索、拍场和表单数据的真实模型评测需要可用聊天模型；真实知识库问答还需要已审核的来源与可用的 RAGFlow 索引。

2026-11-26 在 TASK-002 检查到：i5-13600KF，14 核/20 线程，约 31.8GB 内存；G 盘约 18.9GB 可用，C 盘约 639.8GB。Node 为 24.18.0，Docker CLI 为 29.9.3，Compose 为 5.7.1；当时 Docker Linux 引擎未连接成功。TASK-003 已安装 npm 依赖；TASK-004 已验证 Docker 引擎可用；TASK-005 已准备统一 Compose 和 G 盘绑定目录，业务容器尚未启动。

依据用户最新要求（DEC-006），代码与 PostgreSQL/RAGFlow 持久数据都保留 G 盘，数据绑定项目 data/ 并被 Git 忽略。取代原 C/E 盘 named volumes 建议；镜像层和 Docker 自身日志仍由 Desktop 数据磁盘管理。详细路径和命令以 [Docker 配置](docker-local.md) 为准。RAGFlow 官方起步建议 4 核、16GB、50GB；32GB 主机先运行业务 PG + RAGFlow，再加入观测服务。[RAGFlow 要求](https://raw.githubusercontent.com/infiniflow/ragflow/v1.0.0/docs/quickstart.mdx)

开发可从 WSL2 约 20–22GB 内存预算起步，给 Windows、浏览器和编辑器留余量，这是本项目预算建议，不是已测出的最低配置。Langfuse 官方完整本地栈另给出 16GiB 起步规格，不能保证两套服务在这台机器并行满足官方建议。先用小资料集、外部模型、单任务并发，解析导入与全栈演示错峰；通过 `docker stats` 实测。若发生 OOM，先减少导入并发，仍不足时需扩容或另行决定观测服务部署位置。关闭 Langfuse 只用于开发阶段，不算完整验收。

## 版本策略

| 组件 | 方案基线 |
| --- | --- |
| Node | 24 LTS，现有 24.18.0；首次安装核对包 engines |
| Fastify | 5.x；初始化时锁定确切版本与插件兼容性 |
| LangGraph JS | 1.x；匹配 `@langchain/core` 和 PostgreSQL checkpointer |
| RAGFlow | v1.0.0，CPU + Elasticsearch + MySQL 默认组合 |
| 业务 PostgreSQL | 19.0，用户确认使用已下载镜像并固定 digest |
| Langfuse server | v4.86.0；SDK 独立核对，不把服务端版本当 SDK 版本 |

第三方版本在 `infra/upstream-versions.json` 管理。准备脚本获取固定 release tag、记录实际 commit 和保留许可证；第三方配置生成于仓库内 `infra/*/vendor/`，不提交整份上游源码。自有 Compose、覆盖文件和脚本受 Git 管理。上游内部仍有浮动依赖镜像，第一次真实拉取并通过测试后记录所有镜像 digest；当前不是全镜像锁定构建。npm 依赖在 M1 生成 pnpm-lock.yaml，以后 frozen-lockfile 安装，不在文档伪造尚未安装的精确依赖版本。

## 先完成 Docker Desktop

启用 WSL2 和 Linux containers。安装完成后运行：

```powershell
Set-Location -LiteralPath 'G:\Agent-Demo'
wsl --version
docker version
docker compose version
docker info
```

`docker version` 必须同时出现 Client 与 Server；只有 Client 不算可用。RAGFlow 默认 Elasticsearch 要求 Linux VM 内 `vm.max_map_count >= 262144`，引擎可用后读取：

```powershell
wsl -d docker-desktop -u root sysctl vm.max_map_count
```

若不足，按 Docker/WSL 当前版本设置 Linux VM 参数；临时设置命令如下，重启引擎后需复查，不能只修改普通 Ubuntu 发行版的参数后假定 Docker 已生效：

```powershell
wsl -d docker-desktop -u root sysctl -w vm.max_map_count=262144
```

## 初始化与启动 PostgreSQL / RAGFlow

项目根 `compose.yaml` 是统一入口。完整目录表、初始化和管理命令见 [Docker 配置与 G 盘数据](docker-local.md)。

```powershell
Set-Location -LiteralPath 'G:\Agent-Demo'
pwsh -File scripts/prepare-data.ps1
docker compose config --quiet
# 只启动业务数据库：
docker compose up -d --wait postgres
# 或启动全部服务。缺失的镜像和向量模型会自动下载。
docker compose up -d --wait --wait-timeout 2400
docker compose ps
Invoke-RestMethod http://127.0.0.1:8080/api/v1/system/healthz
```

全新克隆先按 Docker 配置文档运行 `prepare-data`、`prepare-upstream` 和 `init-local-env`。已有环境文件和上游文件可继续使用。

拍卖目录的两张表及迁移已生成，但尚未执行入库；后续初始化参见 [拍卖目录模块](auction-catalog.md)。gard_dev 仅供本地开发，生产应分离迁移与运行账号。RAGFlow 的业务元数据仍由其 MySQL 管理，当前MySQL配置不能直接删除它；改用PostgreSQL需另行验证对应后端及迁移兼容性。

打开 [本地 RAGFlow](http://127.0.0.1:8080)，使用普通账号配置数据集并创建 API token。`infra/ragflow/.env` 的 `ADMIN_DEFAULT_PASSWORD` 对应 `/admin` 的初始管理员账号。根 `.env` 与 RAGFlow 模型供应商设置需要分别填写。[RAGFlow 管理员界面说明](https://ragflow.io/docs/v1.0.0/administrator/management/admin_ui/before_you_begin)

导入 5–10 份虚构 Markdown/TXT，例如参拍流程、预展、保证金说明、取件流程和咨询说明；为文档维护来源 ID、版本、生效日期和主题。导入完成后必须核对切片内容与检索结果，不能以“上传成功”替代“索引完成”。将 API token、dataset ID 写回根 `.env`。

固定版本检索接口的最小请求为 Bearer token + `question` + `dataset_ids`，例如：

```json
{
  "question": "演示拍场如何预约咨询？",
  "dataset_ids": ["替换为实际数据集ID"],
  "page": 1,
  "page_size": 5,
  "include_knowledge_compilation": false
}
```

后续适配器必须处理 HTTP 成功但 JSON code 非 0、无 chunks、资料过期等情况。实时档期通过业务 API，不放到固定知识文档作为事实来源。

## DeepSeek 模型配置

从 [DeepSeek 平台 API Keys](https://platform.deepseek.com/api_keys) 创建 Key，填入根 `.env` 的 `DEEPSEEK_API_KEY`。模型默认为 `deepseek-flash`，可在 `DEEPSEEK_CHAT_MODEL` 指定。客服使用官方 openai Node SDK 访问 `https://api.deepseek.com/responses`，认证与计费来自 DeepSeek。通用任务规划和完整知识回答使用 Flash 的 high 思考档；表单分流与字段抽取、拍场参数、重排和快速知识回答使用 none。所有聊天拍场查询都经 DeepSeek 规划提取条件；直接调用结构化目录 GET 接口时无需模型。模型地址只在本地协议测试时需要改动。填写后先运行 `pnpm eval -- --case=knowledge-commission` 验证真实模型路径。 [DeepSeek Responses API](https://api-docs.deepseek.com/api/create-response/)

在 RAGFlow 的 **Model providers** 添加 **DeepSeek** 并填写 DeepSeek Key。固定的 RAGFlow v1.0.0 原生列表使用 `deepseek-v4-flash`，DeepSeek 会将这个别名路由到当前 Flash 模型。验证通过后，在 **Set default models** 选为 Chat 模型。数据集使用下节的本地 Embedding。 [RAGFlow 模型供应商](https://ragflow.io/docs/v1.0.0/llm_api_key_setup) · [DeepSeek 模型与别名](https://api-docs.deepseek.com/quick_start/pricing/)

## RAGFlow 本地向量模型

```powershell
pwsh -File scripts/prepare-data.ps1
docker compose up -d --wait --wait-timeout 2400 ragflow-cpu
docker compose logs --tail 40 tei
```

启动 RAGFlow 会拉起 RTX 50 系列 GPU 版 TEI。首次启动自动从 Hugging Face 下载模型到 `data/ragflow/tei`。已有模型会从同一个缓存加载。`docker compose ps tei` 显示 `healthy` 后即可开始解析和检索。公开模型无需 API Key。GPU 适配和日志检查见 [Docker 配置](docker-local.md)。[RAGFlow 本地 Embedding 配置](https://ragflow.io/docs/v1.0.0/configurations#embedding-service) · [模型说明](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B)

1. 在 RAGFlow 新建数据集时选择 **Builtin → Qwen/Qwen3-Embedding-0.6B**。使用 API 时将 `embedding_model` 设为 `Qwen/Qwen3-Embedding-0.6B@Builtin`。如需将其作为账号默认值，可在 **Set default models** 的 Embedding 项下选择该模型。
2. 上传 `knowledge/demo-consultation.md` 并解析。在 RAGFlow 的检索测试中用中文提问，核对命中片段。
3. 把数据集 ID、API token 以及经审核的来源映射配置给 Agent。 [RAGFlow 数据集配置](https://ragflow.io/docs/v1.0.0/dataset_configuration) · [数据集 API](https://ragflow.io/docs/v1.0.0/http_api_reference#create-dataset)

已有向量的知识库迁移时，先用新模型创建独立数据集，重新解析并验证检索。确认后更新 `RAGFLOW_DATASET_IDS` 和来源映射，再按需关闭旧供应商。 [RAGFlow 数据集配置](https://ragflow.io/docs/v1.0.0/dataset_configuration)

## Agent 本地 cross-encoder 重排

```powershell
pwsh -File scripts/prepare-data.ps1
docker compose up -d --no-deps --wait --wait-timeout 2400 tei-rerank
Invoke-RestMethod http://127.0.0.1:8082/rerank -Method Post -ContentType 'application/json; charset=utf-8' -Body (@{
  query = '参拍需要提前登记吗？'
  texts = @('拍品目录包含作品图片。', '参拍人请在拍卖开始前办理竞买登记。')
  raw_scores = $false
} | ConvertTo-Json -Compress)
```

`index` 是请求中候选片段的零基索引。上面的测试中，相关片段的索引为 `1`。默认模型 `BAAI/bge-reranker-base` 首次启动下载到 `data/ragflow/tei-rerank`。重排在 Agent 拿到 RAGFlow 候选后执行，无需在 RAGFlow 数据集重复绑定重排模型或重新索引。通过 `infra/ragflow/.env` 的 `TEI_RERANK_MODEL` 更换模型时，需重新校准重排阈值。 [TEI 重排 REST API](https://huggingface.co/docs/text-embeddings-inference/quick_tour#re-rankers)

## 本地 Langfuse

本机沿用现有项目与 Docker 卷。新机器需先准备上游文件和私有环境配置。

```powershell
if (!(Test-Path infra/langfuse/vendor/docker-compose.yml)) { pwsh -File scripts/prepare-upstream.ps1 -Service langfuse }
if (!(Test-Path infra/langfuse/.env)) { pwsh -File scripts/init-local-env.ps1 -Service langfuse }
$lfArgs = @('--project-name','gard-langfuse','--project-directory','infra/langfuse/vendor','--env-file','infra/langfuse/.env','-f','infra/langfuse/vendor/docker-compose.yml','-f','infra/langfuse/compose.local.yaml')
docker compose @lfArgs config --quiet
docker compose @lfArgs up -d
docker compose @lfArgs ps
Invoke-RestMethod http://127.0.0.1:3000/api/public/health
```

本机通过 Langfuse 的 headless initialization 创建了管理员和项目。登录邮箱和密码分别在 `infra/langfuse/.env` 的 `LANGFUSE_INIT_USER_EMAIL`、`LANGFUSE_INIT_USER_PASSWORD`。新部署也可在控制台创建项目并生成项目凭据。根 `.env` 使用对应的 `LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY` 和 `LANGFUSE_ENABLED=true`。修改后重新创建 API 和 worker。宿主机使用 `http://127.0.0.1:3000`，Docker Desktop 内的客服通过 `http://host.docker.internal:3000` 导出。独立的 PostgreSQL、ClickHouse、Redis、MinIO 使用 Langfuse 专属卷。 [上游初始化说明](https://langfuse.com/self-hosting/administration/headless-initialization)

## 从两张图升级到统一工作流

升级到迁移 0009 时，先准备同一版本的 API 与 worker 镜像，停止旧 API 接收请求，并让所有旧 worker 停止领取、结束在途执行。旧 worker 只认识图版本，会把新版只读 run 当作普通表单任务。确认旧进程已退出后执行应用迁移，再启动同版 API 与所有 worker。迁移保留公开 runId、既有检查点标识和草稿。只读问答失败重试时分配新 checkpoint_id；已有表单仍从原检查点继续。

## 前后端与后续业务命令

项目已有开发、构建、测试、数据库初始化和评测命令。数据库写入步骤见 [工作流模块](knowledge-workflow.md)，数据集校验与模型评测入口见 [评估集](evaluation.md)。

使用 frozen-lockfile 安装依赖。Vite 已代理 `/api`，对话页面通过 SSE 接收运行进度。

宿主进程通过 `127.0.0.1` 的 `5433`、`8080`、`8082` 和 `3000` 端口访问本机容器。当前日常 API 与 Worker 通过 Compose 服务名和容器网络访问各服务。

## 排障与保存数据

| 现象 | 检查 |
| --- | --- |
| Docker pipe 不存在 | Desktop 是否启动、WSL2/Linux engine 是否就绪 |
| Git/npm 域名解析失败 | 主机 DNS/代理与镜像源网络；不靠清空项目解决 |
| RAGFlow 不就绪 | compose ps/logs、MySQL/ES 健康、vm.max_map_count、磁盘与内存 |
| 模型 401/403/429 | Key 所属组织、模型权限、速率或 credits；不无限重试 |
| 检索无结果 | embedding 配置、解析状态、dataset ID、过滤条件、资料有效期 |
| SSE 不更新 | 代理缓冲、cookie、运行状态、游标与事件落库 |
| 重启后丢数据 | 项目 data/ 是否仍在、挂载路径是否改变；Langfuse 另查其 named volumes |

PG/RAGFlow 日常使用根目录 `docker compose stop`；`docker compose down` 删除容器和网络但保留 data/。Langfuse 仍使用独立配置和 named volumes，不要把 `down -v` 当普通重启步骤。备份业务 PG 使用 pg_dump 的自定义格式和输出文件参数，恢复测试另建空数据库；RAGFlow 的原始演示知识文件和来源清单也随项目保留。备份、真实 `.env`、上游下载缓存及容器数据均不提交 Git。

迁移 0010 增加子任务队列。升级时先让旧 worker 结束在途任务并退出，执行 `pnpm db:migrate`，再启动同一版本的 API 和 worker。两个单槽副本即可并行处理同一计划内的两个独立任务。单槽单副本仍可运行，任务会顺序领取。已有表单从原检查点恢复。

## TASK-029 的升级与影子比对

0011 新增工作流调用计数及知识影子表。更新依赖后运行 `pnpm build:shared`。升级时先暂停受理、结束在途工作并停止旧 Worker，再对目标业务库应用 `pnpm db:migrate`，同步更新 API 和所有 Worker。新代码可读取旧任务。已有 v2 计划时，回退需先排空或保留兼容 Worker 处理在途任务和可重试任务，旧 Worker 无法识别新增字段。

`pnpm ingestion:shadow` 只比对本地私有清单和已收录快照，输出数量。需要验证写入时使用已经迁移到 0011 的空测试库，单独设置 `GARD_E2E_DATABASE_URL`，主机仅限回环地址，库名以 `gard_e2e_` 开头。执行 `pnpm ingestion:shadow --apply` 两次核对第二次新增为零。不会写 RAGFlow、切换在线版本或读取客服对话。

## TASK-030 的升级和离线验证

0012 为 `workflow_tasks` 增加 `skipped` 状态，并创建 `ingestion_jobs`、`ingestion_items`、`ingestion_steps`。升级顺序沿用 0011，旧进程退出后执行迁移，再一起启用同版 API 与 Worker。旧版本无法识别条件计划和跳过状态，不要混跑。Compose 中挂载的知识目录应包含原始 `guardian-2026-12-06.json`，以便核对相邻条款的版本与摘要。

离线验证使用单独的 PowerShell 会话。将 `GARD_E2E_DATABASE_URL` 指向本机空测试库，库名匹配 `gard_e2e_[a-z0-9_]+`，连接串不带查询参数或片段。`pnpm db:migrate` 读取 `DATABASE_URL`，须先确认它也指向这个测试库。不要用日常库。下列命令从仓库根目录执行。

```powershell
pnpm build:shared
pnpm db:migrate
pnpm ingestion:queue health
pnpm ingestion:queue enqueue
```

后续命令中的 `<jobId>` 和 `<itemId>` 使用上一步输出的 UUID。作业只能读取固定快照。默认用输入摘要去重，也可以给 `enqueue` 传入请求 UUID。同一请求重复运行会返回同一个作业。

| 命令 | 检查内容 |
| --- | --- |
| `pnpm ingestion:queue worker <jobId>` | 逐项分段与质检，当前没有可领取项时退出。省略作业 ID 时处理所有可领取项 |
| `pnpm ingestion:queue status <jobId>` | 查看各状态数量。原始快照有 21 项，完成后再次运行应返回 `claimed: 0` |
| `pnpm ingestion:queue issues <jobId>` | 查看失败条目与需复核的位置。位置为原片段内从零开始的 UTF-16 偏移，末端不含在内 |
| `pnpm ingestion:queue retry <jobId> <itemId>` | 仅将失败项重新排队，随后再次运行 Worker。待复核项不会被自动批准 |
| `pnpm ingestion:queue cancel <jobId>` | 停止待处理和正在处理的项，保留已有结果，拒绝过期执行者写回 |
| `pnpm lots:sample` | 只在内存中检查 5 件书画拍品的首次写入和重复导入，不需要数据库或 ES |

租期由 `INGESTION_LEASE_SECONDS` 指定，取值 3～3600 秒，默认 60 秒。中断后在租约到期时重新运行 Worker 可接管。该快照命令仅做分段和质检。文件入库和发布使用下文的 `ingestion:release`。要跑 `node --test tests/integration/ingestion-queue.test.mjs`，先 `pnpm build`，为该测试另备未迁移的空库，由测试初始化表。

## TASK-031 本机联调

在仓库根目录用独立 PowerShell 会话运行。使用本机 Docker Desktop、现有 `gard-local` 项目和本机开发用 `.env`。需要已初始化的 RAGFlow、TEI 和 PostgreSQL。若仅 RAGFlow 容器处于退出状态，用 `docker compose start ragflow-cpu` 启动已有容器，等健康检查通过。以下脚本使用工作区构建结果，不替换正在运行的 API 和 Worker。

```powershell
pnpm build
docker compose ps ragflow-cpu es01 tei tei-rerank postgres
docker build --tag gard-docling:031 apps/ingestion/docling
```

以下两项使用本机真实存储，分别创建独立临时索引和数据集，正常结束或断言失败时均执行清理。先确认未在 shell 或 `.env` 中启用 `GARD_LIVE_AGENT`。镜像构建阶段需要联网，解析时容器禁网且根文件系统只读。输入由测试脚本合成，无需指定本机文件。

```powershell
$env:GARD_LIVE_LOTS='1'
node --test tests/integration/lot-live.test.mjs
$env:GARD_LIVE_DOCLING='1'
node --env-file=.env --test tests/integration/docling-live.test.mjs
```

下面一组会调用真实 DeepSeek 账户并产生用量。默认关闭。测试通过 Fastify 注入消息，在 `127.0.0.1:5433` 上为每次运行新建随机命名的 `gard_e2e_live_*` 库，执行迁移、种子与检查点初始化，结束后删除。需本地开发数据库账户具备建库能力。一个问题使用现有通用条款，另一个使用临时数据集里的合成专场规则。执行完关闭该 PowerShell 会话，避免后续命令继承这些开关。

```powershell
$env:GARD_LIVE_DOCLING='1'
$env:GARD_LIVE_AGENT='1'
node --env-file=.env --test --test-concurrency=1 tests/integration/agent-live.test.mjs tests/integration/docling-live.test.mjs
```

强制终止进程可能中断清理。若发生异常，先核对本次创建的数据库、`gard_e2e_lots_` 索引和 `gard-e2e-docling-` 数据集的确切标识。不要按前缀批量删除。

## TASK-032 版本发布与在线检索

### 本机已启用环境

前端由 Windows 宿主机上的 Vite 提供，后端采用同一镜像的 API 和两个 Worker。本机数据库已在 [TASK-036](#task-036-日常升级) 迁移到 0014。重启已配置好的本机环境时，从项目根目录执行以下命令。Vite 已启动时请跳过最后一行。不要同时启动另一套占用 3001 的宿主机 API。

```powershell
docker compose up -d --wait
docker compose --profile app up -d --no-deps --no-build --pull never --scale worker=2 --wait api worker
Invoke-RestMethod http://127.0.0.1:3001/health/ready
pnpm --filter @gard/web dev
```

打开 [本机客服](http://127.0.0.1:5173/)，首次访问点击“开始咨询”。试问“查一下齐白石《有余图》的拍品详情”，应返回图录号 2608、专场和官网链接。查询有同名候选时，点选对应问题下的按钮，预约继续保留已填内容。按钮 30 分钟过期，超时请重问。

### 初始化和回退边界

- 新工作区先按前文准备 PostgreSQL、官方目录、RAGFlow 资料及清单、TEI 与模型，再构建 `pnpm build`、`docker build --tag gard-docling:031 apps/ingestion/docling` 以及匹配的应用镜像。容器构建需要网络，Docling 解析过程禁网。
- 升级前检查排队、运行和等待输入的会话，安排无活跃作业的窗口。保留旧镜像、业务库的自定义格式完整备份和表结构，校验归档目录及数据流。先停 API，复核无新增运行后再停 Worker。使用同版本 `app-init` 执行迁移及检查点初始化。核对原有消息、运行、预约和正式拍场记录数，确认迁移完成后再引导知识和拍品。
- 新建环境的 Compose 默认读文件清单并关闭拍品。先执行下节的 `bootstrap`，核实发布状态。配置 ES 时执行 `node infra/app/setup-lot-reader.mjs`，生成只授予 `auction_lots_read` 读取能力的服务账号及本机 `.local/lot-reader.env`。请勿提交该文件或将 ES 管理凭证传给 Worker。完成拍品发布后，在本机根 `.env` 配置 `COMPOSE_KNOWLEDGE_RELEASES=database` 和 `COMPOSE_LOT_SEARCH_ENABLED=true`，再重建应用容器。宿主机的单独开发进程不会自动继承这两个 Compose 设置。
- 若升级失败，先核实迁移位置与已有会话的可读性。此次升级保留 `gard-agent:before-task032`。新容器未替换时可恢复镜像标签并启动旧容器，否则需切回兼容镜像与配置并重建 API 和 Worker。检查就绪接口、两个进程及实际检索。应用回退会丢失新版功能，文件清单无法反映之后的撤回记录，切回前须核对可见范围。回退镜像不会撤销 SQL 迁移。数据库恢复需单独确认恢复点及覆盖影响。

### 选择目标

在独立 PowerShell 会话运行。默认使用显式指定的 `GARD_E2E_DATABASE_URL`，需本机已迁移且已同步目录的 `gard_e2e_*` 测试库。仅在需要操作本机日常库时设置下列开关，勿与测试库变量共用，也不要写入 `.env`。

```powershell
$env:GARD_RELEASE_LOCAL='1'
pnpm ingestion:release list
```

`pnpm ingestion:release bootstrap` 仅用于将既有清单映射至发布库，会逐条核对快照和 RAGFlow 实际切片。相同内容可重复执行，过期条款不会变为有效。不要将演练条款或合成金额发布到日常环境。

### 文件入库

把文件和清单放在 `.local/ingestion-inbox/` 下，使用同目录的普通文件名。每批 1～100 项，单个文件最多 8 MiB，支持文字层 PDF 和 DOCX。键在批次内唯一，同一来源的新版沿用同一个键。以下为 UTF-8 清单 `batch.json` 的字段示例，仅供隔离库演练。

```json
[
  {
    "file": "rules.pdf",
    "key": "annual-guide",
    "title": "演练用提货说明",
    "url": null,
    "scope": { "kind": "general" },
    "effectiveAt": "2026-12-01T00:00:00Z",
    "expiresAt": "2027-01-01T00:00:00Z"
  }
]
```

具体专场用 `{"kind":"session","eventId":"拍卖会ID","sessionId":"拍场ID"}`，填入实际目录标识。文件在作业结束前保持原样。以下命令按返回值替换占位符，审核后再分步发布。

| 操作 | 在 `pnpm ingestion:release` 后追加 |
| --- | --- |
| 入队及幂等重放 | `enqueue batch.json [请求UUID]` |
| 处理到无可领取项 | `worker [作业UUID]` |
| 查看文件状态与质检，失败项目重试 | `status 作业UUID`、`retry 作业UUID 项目UUID` |
| 取消未完成作业 | `cancel 作业UUID` |
| 查看版本、审核、发布 | `show 版本ID`、`approve 版本ID`、`publish 版本ID` |
| 撤回、清理失效资源 | `withdraw 版本ID`、`cleanup` |

清理前先核对目标。撤回即时阻止新答复继续使用该版本，历史消息保留。清理只处理本流程记录的失效资源，不清除原清单对应的知识库。容器在远端创建资源后若完全未收到或保存标识，需要人工核对该次作业，切勿批量按名称删除。

### 拍品与真实服务回归

`pnpm lots:release stage sample` 暂存 5 件公开样本。也可将 `sample` 换成 UTF-8 CSV 或 JSON 数组路径。每批 1～1000 行，文件上限 16 MiB。CSV 必填列为 `eventId,sessionId,lotId,itemCode,artistName,title,sourceUrl`，可增 `creationYear,catalogue`。JSON 结构见 [lotRowSchema](../packages/contracts/src/lots.ts)。逐行检查结果后，以返回的 `release.id` 执行 `pnpm lots:release approve 版本ID` 和 `pnpm lots:release publish 版本ID`，可追加多个 ID。撤回用 `withdraw 版本ID`，清理用 `cleanup`。各版本单独提交，批次中途失败先核对已成功项目。

关闭操作会话后，在新的 PowerShell 中运行下列隔离测试。它们访问本机真实服务，默认关闭，不使用日常发布目标。

```powershell
pnpm build
$env:GARD_LIVE_RELEASES='1'
$env:GARD_LIVE_LOT_RELEASES='1'
$env:GARD_LIVE_JOINT='1'
node --env-file=.env --test --test-concurrency=1 tests/integration/release-live.test.mjs tests/integration/lot-live.test.mjs tests/integration/joint-load.test.mjs
```

旧拍品往返测试仍需另开 `GARD_LIVE_LOTS`。真实 DeepSeek 问答和 Docling 的开关见 [TASK-031](#task-031-本机联调)。

## TASK-033 秋拍增量批次

本机已经发布 5 件初始样本和 30 件增量样本，无须再次导入。试问“查一下齐白石《荷塘双凫》的拍品详情”，核对图录号 2609 和“大观——中国书画珍品之夜•近现代”。[代码导读](code-tour.md)解释了各个阶段。

[初始 5 件](../tests/fixtures/guardian-autumn-2026/lots.json) 继续用于 `stage sample` 和原有集成测试。[新增 30 件](../tests/fixtures/guardian-autumn-2026/painting-30.json) 是核验清单，完整入库批次需包含正文。在本机可直接核验已采集的详情，无需再访问官网。

```powershell
pnpm build:shared
node scripts/guardian-painting-batch.mjs --offline
```

离线模式依赖本机 Git 已忽略的 `.local/task033-detail-图录号.json`，每件一份。没有本地缓存时，去掉 `--offline` 即按清单用无头浏览器访问官网公开详情。若遇 HTTP 403 或内容摘要变化，停止并核对来源。脚本只在全部核验成功后写入带时间戳的本地 JSON，不调用发布接口。

如需在另一个已初始化的本机隔离库复现，在上一节选择好目标，先执行 `pnpm lots:release stage .local/guardian-painting-时间戳.json`，将路径换成实际输出。核对身份、摘要与逐项状态后，再用本批返回的版本 ID 分别执行 `approve`、`publish`。拍品的 `lotId`、图录号和发布版本 ID 各有用途，不能混用。

## TASK-035 入库与验证

工作区需要 0014。[迁移](../apps/api/drizzle/0014_ingestion_feedback.sql)新建动作表，增加修订关系并扩展拍品步骤。从 0013 升级前停止新入队，以旧版完成或安全处理旧策略下的 queued、processing、failed 项，并保留旧镜像、结构和仅在受限目录的备份。迁移遇到上述积压会中止，不改写旧任务策略、摘要或审核状态。隔离测试自动创建随机数据库、执行迁移、验证并回收。手动命令仅指向已迁移的本机专用测试库，使用 `GARD_E2E_DATABASE_URL`，不要同时打开 `GARD_RELEASE_LOCAL`。测试环境与日常环境的命令不能混用。

```powershell
pnpm install --frozen-lockfile
pnpm build
docker build -t gard-docling:035 apps/ingestion/docling
# OCR 和合成测试沿用 031 基础镜像。新安装时仅在本机没有 031 时创建该标签。
docker image inspect gard-docling:031 --format '{{.Id}}'
if ($LASTEXITCODE -ne 0) { docker build -t gard-docling:031 apps/ingestion/docling }
docker build -f apps/ingestion/docling/Dockerfile.ocr -t gard-docling-ocr:035 apps/ingestion/docling
pnpm ingestion:release serve
```

服务在宿主机读取 `.local/ingestion-inbox/`，限定单级文件名、普通文件、每份 8 MiB，批次最多 100 份。PDF 最多 100 页，DOCX 最多 2000 个压缩条目、解压 32 MiB，最多 100 个解析块。只向禁网只读容器标准输入传入当前文件。OCR 使用本机中英文 Tesseract，仅重读被选中的 PDF 页。请按数据使用范围选择允许发给所配置模型的资料。不要启用 LangChain 调试、外部追踪或把收件箱、缓存和凭据放入镜像。

在第二个终端使用同一库、同一项目路径。以下是互相独立的操作示例。只在明确需要时执行修订或清理。发布另按上一节逐项审核后执行。

```powershell
pnpm ingestion:release health
pnpm ingestion:release enqueue batch.json
pnpm ingestion:release status <jobId>
pnpm ingestion:release pause
pnpm ingestion:release resume
pnpm ingestion:release retry <jobId> <failedItemId>
pnpm ingestion:release revise <reviewItemId> correction.json
pnpm ingestion:release cleanup
pnpm lots:release enqueue sample
pnpm lots:release resume <lotJobId> sample
pnpm lots:release status <lotJobId>
pnpm lots:release revise <reviewItemId> <one-corrected-row.json>
pnpm lots:release cleanup
```

- 文件常驻服务每 5 秒更新一次心跳，超过 20 秒或进程不存在时健康检查失败。控制文件按数据库隔离，位于 `.local/ingestion-state/`。暂停阻止下一次领取，已领取项可完成。拍品按批执行，恢复需传原文件复核摘要。文件服务不会代替拍品批命令读取任意路径。
- 文件清单为数组。每项沿用 `file/key/title/url/scope/effectiveAt/expiresAt`。可信来源可显式填写 `template` 为 `rules` 或 `notice`，漏填、`auto`、`mixed` 或出现异常时按需决策。只有人工核实为空页时才在 `blankPages` 填入从 1 开始的页码。`scope` 可限制 `role` 和 `channel`，专场可再限 `lotId`。限定词无法绑定则复核。
- 自动或混排及用过模型的文件必须提供人工 `gold`，可信模板也可以提供以启用对照。每题给 `kind`、`query`、连续原文 `evidence` 数组及原文内的 `answer`，允许 paraphrase、exception、cross_reference、negation、unanswerable。无答案题的证据为空数组、答案为空串。不能凭自动题、自评或单次读回跳过审核。技术故障用 retry，内容问题修订同源单项并再次验证。修订不继承旧审核。
- 动作表的临时恢复产物可能含原文，按资料同等级保护。文件暂存、送审和取消时清空动作缓存。cleanup 另清除终态及失败超过 7 天的动作缓存。收件箱、图录缓存、审核清单和备份由操作者单独管理。作业报告仅显示位置、摘要、计数和诊断。未配置每百万 Token 输入输出单价时费用为空。解析、模型、向量、索引的并发分别受同一数据库的锁限制，默认各 1。
- 文件服务空闲时执行回收，拍品另运行 cleanup。晚到写入需再对账。文件创建前登记空集意图，丢回执时仅回收准确匹配且无文档、无发布引用的空集。拍品通过写入意图、版本摘要、引用和 ES 序号复核后清理。撤回先改生效指针，清理失败可重跑。

### 在线回退

先停新请求和新计划，保持兼容 Worker 直到新格式的在途分支排空，处理等待输入的运行并核对保留结果。停新版 Worker 后在同一目标库运行 `node --env-file=.env apps/api/dist/repositories/workflow-handoff.js`。确认取得独占锁再启动旧 Worker。持锁进程必须覆盖整个旧 Worker 生命周期。失联时立即停止旧 Worker，先核对锁和运行状态。恢复时先停所有旧 Worker，释放锁，再恢复新版 Worker 和入口，复查在途任务没有重复领取。[TASK-035 验证](task035-validation.md)在隔离库回放旧调度代码。TASK-036 在日常环境空队列下切换过应用镜像，未降级数据库。

## TASK-036 日常升级

本机 `gard-local` 运行 0014，`gard-agent:local` 与 `gard-agent:task036` 指向同一镜像，源码为 `5a6cc25`。常规重启按[本机已启用环境](#本机已启用环境)执行，不必重新导入来源或发布拍品。离线入库仍按需启动。

- 从 0013 切换时，先检查运行和入库积压，保存旧应用镜像及 PostgreSQL 结构和完整备份。完整备份仅放在 `G:\Agent-Demo\backups`，验证归档目录和全流读取。停入口、排空并停止 Worker，复核备份后没有新写入才继续。
- 本次通过指定新镜像、禁用重建的 Compose 一次性 `app-init` 执行迁移与检查点初始化。先核对迁移校验和、旧数据及发布指针，再启两个同版 Worker 并只读核验检索，最后启 API。切换前后用新连接分别检查 `/health/live`、`/health/ready` 和 `/api/auction-sessions`，避免复用已关闭的连接。
- 旧镜像保留为 `gard-agent:before-task036`。本次恢复旧应用时已确认没有新任务和业务写入。以后若有新版任务，先按[在线回退](#在线回退)处理。回切镜像保留 0014，不能恢复旧数据。不得用旧备份直接覆盖当前库。
