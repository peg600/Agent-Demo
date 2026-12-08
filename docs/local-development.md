# 嘉德客服本地开发与启动手册

本手册从项目根目录 `G:\Agent-Demo` 使用 PowerShell 7。隔离 PostgreSQL 与 Chromium 的预约流程已验证，RAGFlow 的本地向量与中文检索已在临时数据集通过。正式演示数据集与 Agent 真实 DeepSeek 调用仍待联调。前后端依赖见 [开发环境](development-toolchain.md)，工作流配置及初始化见 [知识问答模块](knowledge-workflow.md)。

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

宿主进程通过 `127.0.0.1` 的 `5433`、`8080`、`8082` 和 `3000` 端口访问本机容器。将来 API 容器化时，通过 Compose 服务名或已配置的容器网络访问各服务。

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
