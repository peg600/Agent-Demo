# 拍卖会与拍场目录

TASK-023 r1 / DEC-019、DEC-022。目录 API 和拍场筛选直接读取业务 PostgreSQL。客服聊天由 DeepSeek 规划提取条件，后端验证类别、题材与日期并调用同一仓储。已结束的真实专场开放拍后咨询，状态仍按实际起止时间显示。

## 来源与同步

中国嘉德 2026 年秋季拍卖会使用官网活动 ID，两个阶段 44 个专场使用官网专场 ID（路径统一为小写）。来源为[官网拍卖结果](https://www.cguardian.com/auctions/auction-result)，核对日期为 2026-12-06。专场汇总的起止范围涵盖线上开价时间。7 个专场的厅名、44 个专场的拍品件数及活动层精确预展时分均保留为空。目录大类和细分题材由本站按专场维护。同系列各分场单独标注，例如瓷器、紫砂、烟壶玉器。查询瓷器可命中御瓷专场；只问御瓷则只匹配御瓷标签。题名无法判断时保留空标签。

在项目根目录设置本机业务库的 `DATABASE_URL`，然后运行：

```powershell
docker compose up -d --wait postgres
pnpm db:migrate
pnpm db:sync-guardian
```

命令在单个数据库事务中导入。稳定 ID 保留表单引用，同 ID 属于其他来源则整批回滚。正式镜像也可执行 `node apps/api/dist/db/sync-guardian.js`。虚构测试目录保留独立入口 `pnpm db:seed`。当库中有真实拍卖会时，列表与推荐只展示真实记录，已有演示详情链接仍可读取。

## HTTP 接口

全部为公开只读 GET，默认仅本机访问；成功响应带目录来源标记 `meta.isDemo` 和 `meta.asOf`，列表另带 `total/page/pageSize`。

| 路径 | 参数 / 内容 |
| --- | --- |
| `/api/auction-events` | `q`、`city`、`status`、`page`、`pageSize` |
| `/api/auction-events/:id` | 拍卖会详情和所属拍场 |
| `/api/auction-sessions` | 上述筛选加 `eventId`、`category`、`subject`、`dateFrom`、`dateTo`、`endedBy`、`sort` |
| `/api/auction-sessions/:id` | 拍场详情和所属拍卖会 |
| `/api/auction-recommendations` | `city`、`category`、`subject`、`limit`；返回拍场及推荐理由 |

分页默认1/12，pageSize最大50。`q`为最长100字符的字面包含搜索，不将百分号或下划线当作通配符。城市精确匹配。

类别：painting、porcelain、jewelry、wine、books、contemporary、other。状态：upcoming、ongoing、ended。拍场排序startAsc/startDesc，时间相同时按ID稳定排序。

`dateFrom`/`dateTo`是北京时间**开拍日期**，格式YYYY-MM-DD，首尾自然日均包含；内部使用[from日00:00，to次日00:00)范围。日期起点大于终点返回400。`endedBy` 单独按结束时间筛选，包含该北京时间自然日。

推荐严格匹配给定的城市、类别和细分题材，优先进行中与未来场次。当前筛选下没有未结束场次时，按最近结束顺序返回官方专场，并说明可预约拍后咨询；显式按状态和日期的列表始终执行给定条件。

参数不合法400，合法ID不存在404，库不可用503，记录违反响应契约500。错误统一为 `{ error: { code, message } }`，不向客户端输出SQL、堆栈或连接信息。

## 页面

| 页面 | 路径 |
| --- | --- |
| 拍卖会列表 | `/events` |
| 拍卖会详情 | `/events/:id` |
| 拍场列表 | `/sessions` |
| 拍场详情 | `/sessions/:id` |
| 规则推荐 | `/recommendations` |
| 基础连接检查 | `/setup` |

页面有加载、失败重试、空结果和分页；筛选变化重置页码，详情路由变化重新加载，过期请求会取消。真实场次详情标出官方出处及核对信息；虚构场次单独标识。

## 验证边界

种子测试覆盖北京时间跨日、跨年、闰日、进行中与未来场次、保留历史样本，以及拍场关联和日期范围。数据库与浏览器验收记录见 [实施结果](result.md)。
