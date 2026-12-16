# Python 迁移复现手册

在 `codex/python-backend` 的工作树根目录使用 PowerShell 7。以下命令针对本机 Docker Desktop 的 Linux x86_64 容器。保留原 Node 工作树与日常服务。当前覆盖 M0 和 M1，尚无 Python HTTP 服务和 Worker。

## 1. 创建独立环境

Node 24.18.0、pnpm 10.34.9、uv 0.12.17。使用 [单独的 Compose](compose.migration.yaml)、回环地址 55433 和具名卷 gard-python_migration-pg。启动脚本只在首次运行时生成独立密码，放在忽略的 `.local/migration.env`。禁止复制原工作树的 .env。已有下列镜像时可跳过拉取。

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
docker pull postgres@sha256:4ea94de574c17f0372722806c949757050fbb1cd7648410fe45d6bba275cc00e
docker pull python:3.13.15-slim-bookworm@sha256:2325bb286ec344af3e5898cc224b5844e2707ac6e26b1632516fd3edc84a5e26
./backend/start-isolated.ps1 -NodeBaseline
```

## 2. M0 · 核对 Node 资产和回放

[清单](baseline/manifest.json)保留公开标识、校验值和时间。57 份 Git 资产包括 0014 及之前的 Drizzle SQL、种子、规则、金标、评测和 Docling 配置。旧本地 task033 原件仅记录 SHA-256。仅 Markdown 对齐换行，原文数据按字节核验。

```powershell
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
node backend/baseline/export.mjs G:\Agent-Demo
node backend/baseline/replay/capture.mjs
$pass = (Get-Content .local/migration.env).Split('=')[1]
$env:DATABASE_URL="postgresql://gard_python_owner:${pass}@127.0.0.1:55433/gard_e2e_baseline"
pnpm --dir apps/api db:migrate
Remove-Item Env:DATABASE_URL
$suffix = ''
foreach($pair in @("dispatch:task-dispatch","checkpoint:checkpoint-concurrency","queue:ingestion-queue")){
 $env:GARD_E2E_DATABASE_URL="postgresql://gard_python_owner:${pass}@127.0.0.1:55433/gard_e2e_"+$pair.Split(':')[0]+$suffix
 $file=$pair.Split(':')[1]
 node --test "tests/integration/$file.test.mjs"
}
Remove-Item Env:GARD_E2E_DATABASE_URL
```

三个集成套件要求新库。重复时执行 `./backend/start-isolated.ps1 -NodeBaseline -Suffix r2`，将循环前的 `$suffix` 改为 `'r2'`。回放固定使用 gard_e2e_replay，可多次运行。比对结构始终读取 gard_e2e_baseline，保留首次迁移好的这个库即可。原 Node 代码和 pnpm 锁定版本见 `node-v1.0`，旧 SQL 与种子取自该标签。

[回放](baseline/replay/node.json)使用真实 Fastify 临时端口与 PG，通过固定时钟和受控任务结果重放两种游标与分支顺序。会话空闲等待缩为 50 ms，不保存 Cookie。两个脚本默认只比对。仅主动更新基线时追加 `--record`，更新前审查白名单、[摘要样例](baseline/node.json)和时间变化。禁止借刷新快照绕过差异。

## 3. M1 · Python 3.13 与数据库

本机允许 uv 安装 Windows 依赖，但 Windows 应用控制限制原生模块加载。采用同一 [uv.lock](uv.lock) 的 Linux wheel，在固定摘要的 Python 3.13.15 容器内执行。依赖均用 uv 校验哈希。宿主 Python 仅安装在当前工作树中，不更改系统 PATH。以下命令从根目录执行。

```powershell
$env:UV_PYTHON_INSTALL_DIR="$PWD\.local\python"
uv python install 3.13.15 --no-bin
Push-Location backend
try {
    uv sync --locked
    uv export --locked --no-emit-project -o ../.local/linux.txt --quiet
    uv pip install -r ../.local/linux.txt --require-hashes --target ../.local/linux-packages --python-version 3.13.15 --python-platform x86_64-manylinux_2_28 --only-binary :all: --no-compile-bytecode --link-mode copy
} finally {
    Pop-Location
}
node backend/run.mjs reference
node backend/run.mjs schema
node backend/run.mjs checkpoints
node backend/run.mjs ready
node backend/run.mjs import G:\Agent-Demo
node backend/run.mjs test
node backend/run.mjs verify G:\Agent-Demo
```

| 步骤 | 核对方式 |
| --- | --- |
| reference | 只读输出独立 Drizzle 对照库的结构摘要。对照 [schema.json](baseline/schema.json)。[DDL](alembic/versions/app_0014.sql)来自该空库的 `pg_dump --schema-only --schema=app --no-owner --no-privileges --no-comments`，去掉 psql 指令、会话设置、注释和空行，保留触发器函数 |
| schema、checkpoints、ready | Alembic 从空库执行 DDL，Python AsyncPostgresSaver 单独初始化 workflow。核对结构、权限、迁移号和检查点列。三个命令只针对 gard_python |
| import | 源库只读、可重复读。固定四表及逐行 SHA-256，目标事务只写空库。完全一致时重复运行只核对。额外数据、原件缺失、结构漂移、过期差异等均停止，不覆盖内容 |
| test | 在已导入的目标库运行 pytest，事务回滚模拟行、检查点和结构变化。不要与其他迁移命令并发 |
| verify | 两库均只读，比对 M0 快照与当前同一时点的有效集合。读回 ES 版本、RAGFlow 片段并检索有效规则。只输出计数与公开引用，不打印凭据或对话 |

[启动器](run.mjs)只负责容器和凭据传递，真实校验在 [Python](src/gard/migration.py)。日常工作树不挂载。源库连接信息和只读探针所需凭据通过标准输入提供，仅 `import`、`verify` 接入日常数据库网络，仅 `verify` 接入检索网络。新库不共享旧应用队列或检查点。没有清理、降级或切换命令。外部服务或本地原件不可用时停止，禁止用模拟结果替代。
