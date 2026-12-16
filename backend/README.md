# Python 迁移复现手册

在 `codex/python-backend` 的工作树根目录使用 PowerShell 7。以下命令针对本机 Docker Desktop 的 Linux x86_64 容器。保留原 Node 工作树与日常服务。M0、M1 是基线准备。已准备好本机工作树可从第 4 节开始。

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

## 4. Python 服务与浏览器

完成 M1 后，在同一个工作树根目录运行。首次确保 Docling、OCR、RAGFlow、TEI、ES 以及原只读资料可用。以下脚本对照的是本机原工作树，禁止把两个工作树设置为同一路径。

```powershell
$old = 'G:\Agent-Demo'
$py = '.\.local\python\cpython-3.13.15-windows-x86_64-none\python.exe'
$env:PYTHONUTF8 = '1'
./backend/prepare.ps1
./backend/build.ps1
$env:GARD_USE_IMAGE = '1'
node backend/app.mjs up $old integration
Invoke-RestMethod http://127.0.0.1:3002/health/ready
./backend/web.ps1
```

[Vue 咨询](http://127.0.0.1:5174/chat) 使用 3002，独立 Cookie。web.ps1 会占用当前终端。只构建前端时用 `pnpm --filter @gard/contracts build` 和 `pnpm --dir apps/web build`。Python 容器不加载旧应用编译文件。Node 用于浏览器、Docker 编排、凭据交接和旧版对照。使用原镜像只执行对照时需要原版本的构建依赖。

- prepare.ps1 只从空运行表的 M1 库建立缺少的副本。联调选 integration，演练选 rehearsal，测试按套件分库。M1 底库保持不写入会话。不要把副本当成日常切换库。
- build.ps1 使用锁定的 Linux 依赖与固定基础镜像。依赖改变时加 `-Refresh`。app.mjs 的 `up` 重建独立 API 和两个 Worker。开发时不设置 GARD_USE_IMAGE，挂载当前源码。检查用 `node backend/app.mjs status $old`，停止用 `node backend/app.mjs stop $old`。
- 原 ES 账号只读 auction_lots_read。启动时另签发限定 Python 库别名的八小时读密钥，发布检查使用五分钟读密钥。过期后执行同一条 up 轮换。受控演示才显式设 GARD_PYTHON_FAQ=1。核对资料仍依赖当前有效版本。可选 GARD_PYTHON_TRACE_PUBLIC 和 GARD_PYTHON_TRACE_SECRET 只供独立的本机 Langfuse 测试项目，默认关闭。不要指向日常项目。

## 5. 验收和性能

另开终端，沿用上面的变量。verify.ps1 默认只做本地检查，每组占指定数据库。不要并发运行使用同一库的套件。带 Live、真实模型或外部检索的实验可能产生调用成本。

```powershell
./backend/verify.ps1 -NodeReplay -Docling -Live
node backend/acceptance/recovery.mjs --restart
& $py -B backend/acceptance/live.py lot follow missing rule similar model sessions
& $py -B backend/acceptance/traces.py
& $py -B backend/acceptance/intents.py
& $py -B backend/acceptance/costs.py
docker exec gard-python-app-worker-1 python -B -m gard.launch evaluate --compare
node backend/acceptance/model.mjs $old
node backend/acceptance/layout.mjs $old
node backend/acceptance/history.mjs $old
node backend/acceptance/node.mjs up $old
try {
    & $py -B backend/acceptance/bench.py business --rounds 2
    & $py -B backend/acceptance/bench.py lookup --parallel 2
} finally { node backend/acceptance/node.mjs stop $old }
```

受控耗时分为消息受理、模拟任务领取到 A → C → B 完成两段。用 `node backend/baseline/replay/capture.mjs --measure` 和 `$env:GARD_MEASURE_REPLAY='1'` 后的 `./backend/check.ps1 -Suite api -Cases tests/test_api.py,-k,node_trajectory,-s` 各跑六轮。结束后清除本终端中的 GARD_MEASURE_REPLAY。Node 使用回环 HTTP，Python 使用 ASGI 测试传输，分开读数。costs.py 只读汇总独立库，重跑会纳入之后的实验。

自测分组可用 `./backend/verify.ps1 -Suite style,qa,api`。NodeReplay 依赖 M0 的 Fastify 产物，Docling 使用本机离线镜像，Live 使用已运行的 5174 和 3002。history 用已签入的历史代码与独立临时库。双端对照使用专用 3003 端口及固定摘要的 gard-agent:local，需本机保留旧镜像。bench 还支持 catalogue、detail，各轮交替访问。注意每个来源每分钟最多新建 20 个访客。按需分开执行。

若需固定最大连接与输出上限，单独执行下列对照。先确保无人使用 3002 或 3003。只对这轮的 Node 副本启用计数器，原镜像与日常服务不变。每个应用进程 10 条物理连接、每次在线调用至多 1800 输出 Token，原有更小的限额保留。若对照进程试图超额连接，或模型调用计数不全，计量失败。不要在该实验前插入其他业务请求。

```powershell
$env:GARD_USE_IMAGE = '1'
node backend/app.mjs up $old integration
try {
    node backend/acceptance/node.mjs matched $old
    & $py -B backend/acceptance/bench.py business --rounds 3 --matched
} finally { node backend/acceptance/node.mjs stop $old }
```

## 6. 隔离入库

```powershell
node backend/ingest.mjs $old ingestion health
Copy-Item -LiteralPath backend/ingestion-samples/lots.json -Destination .local/inbox/demo-lots.json
$job = (node backend/ingest.mjs $old ingestion lots demo-lots.json | ConvertFrom-Json).jobId
node backend/ingest.mjs $old ingestion work $job
node backend/ingest.mjs $old ingestion status $job
node backend/ingest.mjs $old ingestion actions $job
```

| 目的 | ingestion 后的参数 |
| --- | --- |
| 创建批次 | lots 文件名，或 documents 清单名。只接受 .local/inbox 中的文件名。样本见 [ingestion-samples](ingestion-samples) |
| 执行 | work 作业号，或 daemon 持续领取。pause 等当前项结束，resume 恢复。health 检查库结构与连接 |
| 恢复 | retry 作业号 [项号] 只重试失败项，cancel 作业号终止。资料变化用 revise documents 清单名 旧项号，拍品用 revise lots |
| 审核 | status 查看项及 releaseId。核对来源、范围、有效期、报告和证据后，分开执行 approve 版本号、publish 版本号。复核失败项无权发布 |
| 下线 | withdraw 版本号。仅对独立资源执行 cleanup lot 原业务键 或 cleanup document。清理不可用于原 Node 数据 |
| 质量实验 | probe 对合成例外建隔离候选集并复测，禁止发布。scan.mjs 和 official.mjs 准备独立文档，仍需走 documents 和 work |

此例只暂存，旧样本键可能已有历史记录。ingestion 与 integration 的临时索引互相隔离。需要联调时明确选 integration。验收脚本 `& $py -B backend/acceptance/joint.py $old` 在两库创建合成候选，短暂发布、替换并撤回测试拍品。追加 `--sustained` 在 integration 运行三批与 36 问。两者会留下测试记录与未发布候选，结果在 .local/report-*.json。执行前保证没有其他消费者争抢同一批。

## 7. 切换和回退演练

先确认 3002 及 5174 可用，暂停隔离发布、清理和其他验收操作。执行 `./backend/rehearse.ps1 -Original $old`。首轮要求运行表与检查点为空。再演练可用 `-ReuseDrill` 复用空闲副本，不会清库。脚本比对四表摘要、复核外部资产，先验旧镜像，停止两套对照应用后启动 Python 演练库，验证两类健康、Vue、引用、点选和预约重启，再用旧镜像回退，最后恢复 integration。各阶段只操作 gard-python-app、gard-python-baseline，日常仍用 gard-local。中断后先核对进程、队列和外部候选，再按第 4 节恢复。日常切换前另按[计划第 6 节](../PYTHON_MIGRATION_PLAN.md)核验备份与最新快照，严禁直接改端口复用测试写入。
