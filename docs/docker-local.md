# PostgreSQL 与 RAGFlow 本地 Docker 配置

根目录 `compose.yaml` 是统一入口，在 `G:\Agent-Demo` 的 PowerShell 7 中执行命令。Compose 声明端口、依赖、密码和挂载，CLI 负责按声明创建容器；创建后可以在 Docker Desktop 查看日志、停止和启动整个 `gard-local` 项目。

运行时数据和模型缓存都在 `data/`，均已由 Git 忽略。

## 启动 API 和多个 worker

完成本地环境初始化后，在仓库根目录运行：

```powershell
docker compose --profile app up -d --build --scale worker=2 api worker
docker compose ps api worker
```

`app-init` 在业务 PostgreSQL 就绪后执行迁移并初始化检查点，成功后 API 与 worker 才能启动。API 的宿主端口默认是 `127.0.0.1:3001`，worker 无宿主端口。导入已核对的 44 个嘉德秋拍真实专场可执行 `docker compose --profile app run --rm --no-deps app-init node apps/api/dist/db/sync-guardian.js`，支持重复同步。在独立演示库中可以运行 `docker compose --profile app run --rm --no-deps app-init node apps/api/dist/db/seed.js`。开发时选择宿主进程或 Compose 启动应用，避免同时使用同一队列而额外增加执行副本。

副本数和每个进程的并发数可分别调整。保持默认配置时每个副本执行一条 run。以下 PowerShell 命令将正在运行的部署调为两个副本，每个副本最多同时执行两条 run。

```powershell
$env:WORKER_CONCURRENCY = '2'
docker compose --profile app up -d --no-deps --scale worker=2 worker
```

持久设置可写入根目录 `.env`，有效整数范围为 1–16。worker 收到正常停止信号后继续为已领取的所有 run 续租并交付结果，Compose 提供 5 分钟退出宽限期。估算 PostgreSQL 容量时，检查点连接数上限是副本数 × 单进程并发 × 3；还应计入 API、worker 业务连接以及运维余量。并发数较大时也要核对模型配额和检索服务容量。

API 仍可独立接收请求。数据库、RAGFlow 和 TEI 在容器里通过服务名访问。若连接自有服务，可使用 `COMPOSE_DATABASE_URL`、`COMPOSE_CHECKPOINT_DATABASE_URL`、`COMPOSE_RAGFLOW_BASE_URL`、`COMPOSE_RERANK_BASE_URL` 及 `COMPOSE_LANGFUSE_BASE_URL` 覆盖地址。默认业务库使用初始化脚本生成的密码；自行指定含 URL 特殊字符的密码时，在连接串中对其编码。知识清单与审核 FAQ 使用挂载的 `knowledge/` 目录。只指定 `api worker` 启动应用时，知识服务请按本手册另行启动。

## 复现 worker 容量对照

在仓库根目录运行 `./scripts/benchmark-workers.ps1 -CompareConcurrency`，依次测量 1×2、2×1、2×2、4×1。然后运行 `./scripts/benchmark-workers.ps1 -CompareConcurrency -SkipBuild -Reverse` 在同一镜像上倒序复测。不加 `-CompareConcurrency` 仍可复现 1×1、2×1、4×1 的副本数对照。脚本使用独立 Compose 项目和临时数据库，需要宿主端口 `127.0.0.1:53101`、Node.js 24 及访问本机 Docker 引擎的权限。每档 JSON 明细保存在 `.local/benchmarks/` 的本次运行目录。脚本退出时清理临时容器。外部服务使用固定响应与延迟。[并发压测结果](history/TASK-018/r1-01-result.md)

## 文件与数据位置

| 文件或目录 | 用途 |
| --- | --- |
| `compose.yaml` | 统一组合两个服务栈 |
| `infra/compose.postgres.yaml` | 业务 PostgreSQL 19.0 |
| `infra/ragflow/compose.yaml` | RAGFlow v1.0.0、五个基础依赖和 NVIDIA TEI 向量与重排服务 |
| `.env` | 业务数据库密码与应用配置，已忽略 |
| `infra/ragflow/.env` | RAGFlow 内部服务密码，已忽略 |
| `infra/ragflow/vendor/` | 固定 v1.0.0 官方模板、启动脚本和 SQL，已忽略，可由脚本重新下载 |
| `data/` | 本机实际持久数据，整个目录已忽略 |

```text
G:\Agent-Demo\data\
├── postgres\                 业务数据库，内部为 19/docker
└── ragflow\
    ├── elasticsearch\        检索索引
    ├── mysql\                RAGFlow 元数据
    ├── minio\                上传的文档及对象文件
    ├── kvrocks\              缓存和运行状态
    ├── nats\                 持久消息队列
    ├── logs\                 RAGFlow 应用日志
    ├── cache\                RAGFlow 自身的 /root/.cache
    ├── tei\                  Hugging Face 向量模型缓存
    └── tei-rerank\           Hugging Face 重排模型缓存
```

这里使用 bind mounts，不使用匿名卷存储这些数据。PostgreSQL 19 挂载目标是 `/var/lib/postgresql`，不能照搬旧版17的 `/var/lib/postgresql/data`。MySQL 首次初始化使用 `lower_case_table_names=1` 适配 NTFS；以后有数据时不能随意修改该值。

镜像层、容器可写层和 Docker 控制台日志仍由 Docker Desktop 数据磁盘管理，绑定项目目录不会把 Docker 的全部内容迁到 G 盘。Compose 已限制控制台日志大小。不要直接编辑数据库原始文件；备份业务 PG 使用 pg_dump，整套 RAGFlow 数据应在停止服务后统一备份。

## 端口

| 服务 | Windows 访问地址 | 容器端口 |
| --- | --- | --- |
| 业务 PostgreSQL | `127.0.0.1:5433` | 5432 |
| RAGFlow 网页和 API | `http://127.0.0.1:8080` | 80 |
| Elasticsearch | 仅内部 `es01:9200` | 9200 |
| MySQL | 仅内部 `mysql:3306` | 3306 |
| 对象存储 | 仅内部 `minio:9000`，控制台 `minio:9001` | 9000/9001 |
| Kvrocks | 仅内部 `kvrocks:6379` | 6379 |
| NATS | 仅内部 `nats:4222`，监控 `nats:8222` | 4222/8222 |
| TEI 向量推理 | 仅内部 `http://tei:80` | 80 |
| TEI cross-encoder 重排 | `http://127.0.0.1:8082/rerank` | 80 |

业务数据库名称 `gard_agent`，用户 `gard_dev`，密码取根 `.env` 的 `POSTGRES_PASSWORD`。RAGFlow 默认管理账号见上游说明，初始密码取 `infra/ragflow/.env` 的 `ADMIN_DEFAULT_PASSWORD`；不要把文件内容贴到聊天或提交 Git。RAGFlow 的 MySQL 和业务 PostgreSQL 各司其职，不能省去 MySQL。

## 当前电脑直接使用

已有环境文件和 vendor 可直接复用。运行目录准备脚本会补齐新增的模型缓存目录。

```powershell
Set-Location -LiteralPath 'G:\Agent-Demo'
pwsh -File scripts/prepare-data.ps1
docker compose config --quiet
docker compose up -d --wait --wait-timeout 2400
docker compose ps
```

只先启动业务数据库：

```powershell
docker compose up -d --wait postgres
docker compose exec postgres psql -U gard_dev -d gard_agent -c 'select version();'
```

只启动 RAGFlow 及其依赖：

```powershell
docker compose up -d --wait --wait-timeout 2400 ragflow-cpu
Invoke-RestMethod http://127.0.0.1:8080/api/v1/system/healthz
```

PG/RAGFlow 按本机镜像摘要固定，复用现有镜像。基础依赖和 TEI 使用各自的版本标签，缺少的镜像会自动下载。`docker compose pull` 拉取镜像，TEI 在首次启动时下载各自的模型权重。

TEI 使用适配 RTX 50 系列的 `120-1.10` 镜像和一张 NVIDIA GPU，通过 Windows Docker Desktop 的 WSL2 后端访问 GPU。镜像使用 FP16 推理，批次 token 上限为 2,048。可用 `docker compose logs tei` 查看 CUDA 初始化。[Docker GPU 配置](https://docs.docker.com/desktop/features/gpu/) · [TEI 硬件支持](https://huggingface.co/docs/text-embeddings-inference/en/supported_models#supported-hardware)

无权重缓存时，TEI 从 Hugging Face 下载公开的 `Qwen/Qwen3-Embedding-0.6B`，权重约 1.19 GB，无需模型 API Key。已有的 `data/ragflow/tei` 缓存可复用。RAGFlow 网页可以先启动，等 `docker compose ps tei` 显示 `healthy` 后即可使用向量检索。新建数据集时选用同一个 Builtin 模型。[本地开发](local-development.md#ragflow-本地向量模型) · [TEI 自动下载方式](https://huggingface.co/docs/text-embeddings-inference/quick_tour)

Agent 的 cross-encoder 由独立的 `tei-rerank` 服务托管。默认下载公开的 `BAAI/bge-reranker-base`，无需 API Key，并与向量 TEI 共用本机 NVIDIA GPU。它有自己的 `data/ragflow/tei-rerank` 缓存和 loopback 端口。已有 RAGFlow 时，可只添加这个服务。 [模型说明](https://huggingface.co/BAAI/bge-reranker-base)

```powershell
pwsh -File scripts/prepare-data.ps1
docker compose up -d --no-deps --wait --wait-timeout 2400 tei-rerank
docker compose logs --tail 40 tei-rerank
```

## 全新克隆时准备

以下初始化命令仅在对应文件不存在时运行；脚本会拒绝覆盖已有密钥或上游文件：

```powershell
pwsh -File scripts/prepare-data.ps1
pwsh -File scripts/prepare-upstream.ps1 -Service ragflow
pwsh -File scripts/init-local-env.ps1 -Service app
pwsh -File scripts/init-local-env.ps1 -Service ragflow
docker compose config --quiet
```

数据路径相对 Compose 文件解析，移动整个仓库后会跟随新位置；如果仍希望数据在 G 盘，应保持项目位于 G 盘。文件挂载设置 `create_host_path: false`，缺文件会报错，避免 Docker 把缺少的脚本误建成目录。

## 日常管理与边界

```powershell
docker compose logs --tail 100 ragflow-cpu
docker compose logs --tail 100 mysql es01
docker compose logs --tail 100 tei
docker compose stop
docker compose start
# 删除容器和网络，保留项目 data/ 数据：
docker compose down
```

统一使用根 Compose 管理，不要交替用子文件创建不同项目。变更 Compose 或环境文件后用 `docker compose up -d` 应用，`restart` 不会更新容器配置。已有数据库修改 `.env` 密码也不会自动修改库内账号密码。

Docker VM 的 `vm.max_map_count` 已读取为262144，满足当前 ES 基线；重启 Desktop 后可重新检查。G 盘目前约18.4GiB可用，是否够用取决于导入、索引、日志和缓存增长。ES 保留5/3/2GB磁盘水位，空间不足时限制写入；不要通过关闭水位保护解决磁盘不足。

RAGFlow 的 Chat 使用外部 DeepSeek。向量和 cross-encoder 推理在本机 NVIDIA GPU 上执行。内置 DeepDoc 的 OCR、版面分析与表格识别使用 CPU，并维护自己的资源缓存。当前验证范围见 [实施结果](result.md)。

依据：[固定 RAGFlow Compose](https://github.com/infiniflow/ragflow/blob/v1.0.0/docker/docker-compose-base.yml)、[PostgreSQL 官方镜像](https://hub.docker.com/_/postgres)、[MySQL 大小写设置](https://dev.mysql.com/doc/refman/8.0/en/server-system-variables.html#sysvar_lower_case_table_names)。
