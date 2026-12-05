# CI 制品字节计量 · 双 SQLite 分片退役演练台

两个下载进程把 CI 制品的传输字节数分别写入两份 SQLite 库（`shard_a.db` / `shard_b.db`，
对应页面上的「入口 A / 入口 B」）。准备缩减下载进程时，值班员需要撤下其中一份库，
同时**继续查询每个制品的累计下载量、继续接收上报**。

本仓库用一个 Flask 本地演练页把整条退役流程做成可操作、可交错、可故障注入的演练：

- 从 **两个入口**上报字节增量（带 `event_id` 幂等键）；
- 按制品查询 **跨两份库去重后的累计字节**；
- **下载进程故障后的遗留队列补报核对（③）**：粘贴由现有上报请求组成的 JSON 数组
  （最多 100 条、每条带 `event_id`），队列内同号同值只保留第一条、同号异值标冲突，
  并按编号只读核对 A/B 两库台账，逐条给出「已到账 / 未到账 / 冲突」；
  预览后可下载**只含未到账且无冲突**的请求清单（格式沿用上报 JSON），
  下载时用两库同一时点快照重新核对，预览后新增的真实入账会被自动剔除；
- 启动对指定分片的退役，操作先停在 **生效前暂停检查点**——此时仍可查询、上报；
- 在检查点选择 **继续切换** 或 **模拟失败**；切换窗口内上报可选
  **短等（wait，超时 503 可同 ID 重试）** 或 **立即转到保留库（redirect）**；
- 切换流程：`draining（切换窗口）→ merging（目标库幂等合并进保留库，单事务）→ completed（路由切 retired）`；
- 任一环节故障/中止 → **回滚为双分片读写**，已确认的上报（含已 redirect 到保留库的）全部保留并计入总量；
- 退役成功后一键 **把退役库文件移到 `data/retired/` 归档**，然后 **重启服务/容器**，
  仍能查到完整总量、两个入口的新上报仍写入保留库。

## 用 Docker Compose 启动（推荐）

```bash
docker compose up --build -d        # 构建并后台启动
docker compose ps                   # 健康状态
# 打开 http://localhost:8000
docker compose logs -f drill        # 看日志
docker compose restart drill       # 验证“移库后重启”的持久化
docker compose down                 # 停止；数据保留在宿主机 ./data
```

- 端口：`8000:8000`
- 数据卷：`./data:/data`（两份分片库、`coordinator.db` 控制面状态、`retired/` 归档库都在宿主机）
- 健康检查：`GET /api/health`（容器内用 Python 标准库探测，无需 curl）
- 切换窗口默认 1200ms（`DRILL_SWITCH_DELAY_MS` 可调），方便在页面/自测中制造交错。

> 没有 Docker 时也可以本地直接跑（需要 Python 3.11+）：
>
> ```bash
> python3 -m venv .venv && . .venv/bin/activate
> pip install -r requirements.txt
> DRILL_DATA_DIR=./data python -m drill.server     # http://127.0.0.1:8000
> ```

## 页面操作导览

1. **分片状态卡**：A/B 两库的事件数、库内字节合计、文件大小与当前状态
   （正常 / 切换目标 / 待移库 / 已移走）。
2. **① 上报字节增量**：选入口、填制品名与字节数；`event_id` 预填（可换、可留空自动生成）。
   策略三选一：
   - `默认短等`：切换中请求短暂等待切流结果；
   - `显式短等 wait`：自定义等待毫秒数，超时返回 `503 SWITCH_IN_PROGRESS`，**本次未入账**，
     结果框提供「用同一 event_id 重试」；
   - `转到保留库 redirect`：切换窗口内立即写入保留分片。
   成功结果会显示实际写入的物理库与路由（`home` / `redirect_to_retained` /
   `waited_then_retained` / `waited_then_restored_home` / `all_to_retained`）。
   成功后可点「用同一 event_id 重放一次」验证幂等去重。
   另有「生成示例流量」（6 条固定事件、交错落在两入口）与「重置演练数据」。
3. **② 查询总量**：输入/选择制品名查询；留空看全部制品表。
   大数字为**跨片按 `event_id` 全局去重**后的权威累计，并给出按原始入口的贡献条、
   被折叠的跨片重复数与载荷冲突（正常为 0）。
4. **③ 遗留队列核对（下载故障后补报）**：在文本框粘贴遗留队列 JSON 数组
   （或点「填入示例队列」，示例含 6 条与「生成示例流量」固定 ID/载荷一致的记录、
   同号同值副本、队列内同号异值、台账同号异值四类样例）→「核对预览」：
   - 汇总卡显示输入条数、唯一编号、折叠副本数、已到账/未到账/冲突/可下载条数与快照时点；
   - 表格逐条给出 `event_id`、制品、字节、队列内副本情况、A/B 两库各自核对结果与结论标签
     （<span style="color:#075985">未到账·可补报</span> / 已到账 / 冲突），「核对依据」展开完整判定理由；
   - 「下载补报清单」以附件保存 `legacy-requeue-<UTC时间戳>.json`，内容为**下载时刻重新核对后**
     仍未到账且无冲突的首见请求数组；「复制清单 JSON」可直接拿到同一清单；
   - 预览后若在①区真实上报了其中某条，页面出现黄色「台账已变化」提示，下载时服务端会自动剔除该条；
   - 开始退役（含 paused 检查点）或退役生效后，本区自动禁用并显示门禁原因；失败回滚恢复双分片后自动重新开放。
5. **④ 退役编排**：选要撤下的分片 →「开始退役」→ 出现带步骤条的检查点卡片：
   - 暂停态：「▶ 继续切换」（可勾选注入故障，故障点可选切换窗口/合并事务/切流提交，
     可设窗口延迟）或「⛔ 模拟失败（回滚双分片）」；
   - 切换中：可「🛑 注入中止并回滚」；
   - 成功：显示合并条数与「📦 移走退役库」按钮；移库后显示归档路径与重启指引；
   - 失败：红色卡片展示原因与「双分片已恢复」，可关闭后开始新一轮。
   下方「退役操作记录」表保留全部操作、错误与合并/移库明细。
6. **⑤ 台账 + 操作日志**：最近 40 条已入账增量（含物理库与原始入口标记）与浏览器端操作日志。
   页面每 1.5s 轮询状态、每 3s 刷新总量与台账；队列预览不自动轮询，由值班员点「核对预览」更新，
   但下载始终在服务端按最新台账重新核对。

## HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 |
| GET | `/` | 演练页 |
| GET | `/api/state` | 路由模式、活动/最近操作、分片状态、配置、数据目录 |
| POST | `/api/report` | 上报增量。body：`entry(a/b)`、`artifact`、`bytes`、可选 `event_id`、`note`、`switch_policy(normal/wait/redirect)`、`wait_timeout_ms` |
| GET | `/api/totals?artifact=…` | 去重后总量；不带 artifact 返回全部制品与跨片重复统计 |
| GET | `/api/increments?artifact=…&limit=40` | 已入账台账（原始行，带 `physical_shard`） |
| POST | `/api/queue/preview` | 遗留队列核对预览。body 为上报请求 JSON 数组（≤100 条、每条含 `event_id`），也接受 `{"items":[…]}`；返回 `summary`、逐条 `items`（`status=pending/arrived/conflict`、队列变体、两库命中/异值、判定理由、首见 `request`）与预览时点 `eligible` 清单。只读核对 |
| POST | `/api/queue/download` | 下载补报清单：body 同预览；**下载时刻**在单个只读事务内 ATTACH 两库取同一时点快照重新核对，返回 `application/json` 附件 `legacy-requeue-<UTC时间戳>.json`（数组，仅含未到账且无冲突的首见请求，字段与 `/api/report` 请求一致）；响应头含 `X-Queue-Eligible-Count` / `X-Queue-Snapshot-At` |
| POST | `/api/retire/start` | `{target:"a"|"b"}`，创建停在 paused 的退役操作 |
| POST | `/api/retire/<id>/resume` | `{switch_delay_ms?, inject_failure?, fail_stage:"drain\|merge\|cutover"}`，后台执行切换 |
| POST | `/api/retire/<id>/fail` | 暂停态立即回滚；切换中置中止信号，线程在检查点回滚 |
| POST | `/api/retire/<id>/detach` | 把退役库文件（含 -wal/-shm/-journal 若有）移到 `data/retired/` |
| GET | `/api/ops` | 退役操作历史 |
| POST | `/api/seed` | 生成示例流量（固定 event_id，重复调用幂等） |
| POST | `/api/admin/reset` | 清空 `data/` 运行期数据并恢复双分片初始态（有活动退役时拒绝） |

错误约定：`400 VALIDATION_ERROR`（队列非数组/超过 100 条/缺 `event_id`/载荷非法等）、
`409 CONFLICT/RETIREMENT_STATE/QUEUE_GATE`（同 event_id 不同载荷、活动操作冲突、终态再操作、
retired 后再开退役；队列核对在 switching/retired 或存在 paused/draining/merging 退役操作时返回
`QUEUE_GATE`）、`404 NOT_FOUND`、
`503 SWITCH_IN_PROGRESS`（短等超时且**未入账**，带 `retry_after_ms`）、
`500 LEDGER_READ_ERROR`（队列核对时任一库文件缺失/损坏/查询失败，读不全即报错，不产出清单）。

## 遗留队列补报核对（下载进程故障场景）

下载进程故障后，值班员要从遗留队列里挑出**应补报的制品计量**。该流程是与退役编排正交的
独立工作流，实现在 `drill/queue.py` + `/api/queue/*` 路由 + 页面第 ③ 区：

- **门禁**：仅当 `routing_mode=dual` 且 `active_op_id` 没有指向
  `paused/draining/merging` 操作时可用（paused 检查点模式仍是 dual，必须额外检查活动操作）。
  页面据此禁用输入与按钮并显示原因；服务端 `ensure_queue_gate()` 强制返回 `409 QUEUE_GATE`。
  退役失败回滚清空活动操作、恢复 dual 后门禁自动重开。
- **输入校验**：裸数组或 `{"items":[…]}`；1–100 条；每条为对象且带非空 `event_id`
  （≤128 字符）、非空 `artifact`（≤200）、非负整数 `bytes`；非法即 `400 VALIDATION_ERROR`
  并指明第几条。原始请求对象的全部字段（`entry/note/client_ts/…`）原样保留，下载清单因此
  可直接作为 `/api/report` 的请求体逐条重放。
- **队列内归并**：按 `event_id` 分组并保持首次出现顺序；组内每条都与**第一条**比较
  `(artifact, bytes)`——完全相同则视为同值副本，规范行只保留第一条（`queue_copy_count`
  记录副本数，`duplicate_rows_collapsed` 统计折叠行数）；任一不同则整组标 `conflict`，
  `queue_variants` 保留全部变体（输入序号/制品/字节）供核对。
- **两库核对（同一时点、只读）**：`read_ledger_snapshot()` 用一个 `mode=ro` 的只读连接
  打开 `shard_a.db`，再以只读 URI `ATTACH` `shard_b.db`，显式 `BEGIN` 一个读事务后依次
  读取两库 `increments` 全表——两条 SELECT 共享同一快照时点，避免“两库不同时刻”。
  核对全程没有任何写路径（SQLite 自身也会拒绝只读连接上的写入）；自测用前后文件 SHA-256
  与目录列表证明预览/下载均不改台账。任一库文件不存在、挂载/查询失败（损坏等）统一抛
  `LEDGER_READ_ERROR`（500），**读不全就报错**，绝不输出清单。
- **结论判定**：队列代表行与两库全部同编号行比较——存在载荷不同的台账副本 →
  `conflict`（台账同号异值）；否则存在同号同值副本 → `arrived`（已到账，记录命中的
  物理分片与入账时间）；都没有 → `pending`（未到账）。`eligible` 只收 `pending` 的首见请求。
- **预览与下载分离、下载时重核**：`/api/queue/preview` 只给预览结论；`/api/queue/download`
  每次请求都重新校验输入、过门禁、取**最新**两库快照再分类，因此预览后值班员通过①区
  真实上报入账的条目（真实上报照常走 `/api/report` 事务）在下载时会自动变为已到账并被剔除。
  页面下载用 `fetch` 取 blob 触发浏览器保存，文件名由 `Content-Disposition` 给出；
  下载成功后还会静默刷新一次预览表，使页面与文件同一时点。值班员也可以改完文本框直接
  重新预览或直接下载新清单（接口无状态，队列数组随请求提交）。

## 一致性与故障语义（实现要点）

- **只计一次**：每条增量的 `event_id` 是幂等键，分片表内 `PRIMARY KEY`；
  上报前还会跨两片做一次同 ID/同载荷检查；总量查询对两片（退役后只读保留库）的行
  按 `event_id` 去重（稳定取首见行），并报告 `duplicates_collapsed` 与载荷冲突。
  因此重放、切换期 redirect 与合并副本都不会重复计数。
- **未入账不计**：只有 SQLite 事务提交后接口才返回成功；短等超时返回 503 时不写任何行；
  合并在单事务内 `INSERT OR IGNORE … SELECT`，故障即回滚。
- **失败恢复**：任何切换故障/中止都把 `coordinator.db` 中的路由模式置回 `dual`、
  清空活动操作；目标库全程不被修改/删除；保留库中已提交的 redirect 等写入继续存在，
  总量（跨片去重）完整。短等中被唤醒的上报在回滚后改投恢复的本入口库。
- **成功与重启**：合并提交后才把模式置为 `retired` 并通知等待中的上报；
  detach 只移动目标库文件；重启时 `bootstrap()` 读取控制面状态——retired 模式只初始化
  保留库、**不会把已移走的退役库重建为空库**；切换中崩溃的残留操作会被判定失败并回滚 dual。
- **持久化布局**（`DRILL_DATA_DIR`，容器内 `/data`）：
  ```
  data/
    shard_a.db            # 入口 A / 下载进程 1 的库（退役后被移走）
    shard_b.db            # 入口 B / 下载进程 2 的库（最终保留库，含合并历史）
    coordinator.db        # kv 路由模式 + ops 退役状态机（独立于分片）
    retired/
      shard_a.retired-<时间戳>-<随机>.db   # 移走的退役库归档，仍可独立打开核对
  ```

## 自测

```bash
# 全流程 E2E：脚本自行在临时目录拉起真实 python -m drill.server 子进程，
# 含并发交错、四种场景与一次真实进程重启（仅依赖标准库 + 被测环境的 Flask）
python scripts/self_test.py

# 对已用 Docker Compose（或任意方式）启动的服务做在线交错/失败冒烟
python scripts/self_test.py --base-url http://localhost:8000
```

覆盖的场景（最近一次运行：**124 项断言全部通过**，5 个自托管场景）：

1. 基础双入口上报、指定制品总量、同 ID 重放去重、异载荷 409、参数校验、页面与静态资源；
2. 成功切换 × 上报交错：暂停期上报、`wait` 成功落保留库、`redirect` 立即转保留库、
   保留入口正常、`wait` 150ms 超时 503 且不计、并发查询单调；合并 A→B 2 条；
   超时事件同 ID 重试入账；权威总量 530/8，并对照朴素 `UNION ALL`=680 vs 去重=530；
   detach 移库；**杀掉并重启服务进程**后总量仍 530/8、两入口新上报后 540/10、归档库可打开且 A 历史=150；
3. 退役失败：暂停点模拟失败回滚；合并事务注入故障回滚（物理断言 A 的 5 条在 A、
   B 仅 `b1/redir`，合并副本未进入 B）；短等上报回滚后改投 A；已确认上报总量 3770/7；
   随后再次退役成功（合并 5 条）→ 3783/8 → 移库后不变；
4. 切换窗口中手动中止：等待中的上报被唤醒改投 A（109/2）、操作 failed、活动操作互斥 409。
5. **遗留队列核对（51 项断言）**：9 条输入/7 个唯一编号（同号同值副本折叠、队列内
   400/401 异值冲突、队列 999 vs 台账 500 的台账异值冲突、2 条两库已到账、3 条未到账）；
   预览计数与逐条状态/理由/首见请求逐字段断言；**预览前后分片文件 SHA-256 不变且无
   -wal/-shm（只读）**；**预览后经 `/api/report` 真实补报 `q-pend-1` 入账**，重新预览
   变为已到账；下载（校验附件文件名/`X-Queue-Eligible-Count`/响应体）只含下载时刻仍
   未到账的 2 条并证明下载只读；新数组直接下载得到新清单；8 类非法输入 400；
   paused/retired 门禁 409 `QUEUE_GATE`、失败回滚后门禁重开；独立临时服务验证
   缺库文件与库损坏均 500 `LEDGER_READ_ERROR`（预览与下载两条路径）；页面/JS/CSS 包含新入口。

另用 jsdom 24 加载**真实服务下发的页面与 `app.js`**（fetch 桩转打真实 Flask 子进程）
做了 25 项队列区块交互冒烟：种子→填入 12 条示例→预览标签/汇总/清单计数→
经页面①表单真实上报预览中的 `evt-legacy-001`→黄色变化提示→点下载（拦截 blob 与
附件名并解析文件）确认下载清单只剩 2 条→下载后静默刷新预览同步→复制清单→
开始退役后门禁禁用并显示原因→模拟失败回滚后控件恢复，**25/25 通过、0 个页面脚本错误**
（该 jsdom 驱动脚本在交付环境的临时目录中运行，依赖 `npm i jsdom`；仓库内回归以
`scripts/self_test.py` 场景 5 为准）。对常驻服务的 `--base-url` 在线冒烟同步增加队列段，
最近一次 **14/14 通过**（原交错/失败 9 项 + 队列预览/折叠/下载 5 项）。

## 已实现 / 已验证 / 未完成项

**本次新增（遗留队列补报核对）**

- 新增 `drill/queue.py`：队列数组校验（≤100、每条带 `event_id`）、队列内同号同值保留首条/
  同号异值冲突分组、`mode=ro` + ATTACH 的两库同一读事务快照读取、按编号对两库的
  arrived/pending/conflict 分类与可下载清单生成；
- 新增 API `POST /api/queue/preview` 与 `POST /api/queue/download`（附件 JSON、下载时重核、
  响应头计数/快照时点），新增错误码 `QUEUE_GATE`(409) 与 `LEDGER_READ_ERROR`(500)；
- 演练页新增第 ③ 区（粘贴文本框、示例队列、汇总卡、逐条结论表、依据展开、清单 JSON、
  下载/复制/清空、门禁横幅与控件禁用、台账变化提示），原退役编排/台账顺延为 ④/⑤；
  `app.js` 新增队列状态机与下载 blob 流程，`styles.css` 新增队列样式；
- `scripts/self_test.py` 新增场景 5（51 项断言，含题目要求的**队列内同号冲突**与
  **预览后新增入账再下载剔除**两个关键用例，以及只读哈希、门禁、读不全、输入校验），
  `--base-url` 在线冒烟新增队列段。

**已实现（既有能力保持不变）**

- Flask 应用（`drill/` 包：配置、SQLite 存储与跨片去重、退役状态机与路由、API、中文单页）；
- 两份独立 SQLite 分片 + 独立 coordinator 状态库；Dockerfile 与 docker-compose.yml（含健康检查、`./data` 卷、可调切换窗口）；
- 幂等上报、跨片 event_id 去重总量、503 未入账语义、wait/redirect 两种切换策略；
- paused 检查点、继续、三类故障注入、窗口中止、失败回滚双分片、成功合并、detach 移库、
  重启恢复（含崩溃残留恢复与不重建已移走库）；
- 示例流量、重置、操作历史、台账、轮询与操作日志；
- `scripts/self_test.py`（自托管全流程 5 场景 + `--base-url` 冒烟）。

**已验证（在本交付环境内实际执行，2026-12-05）**

- 用 `/tmp/drillvenv`（Python 3.11.2 + 按 `requirements.txt` 安装的 Flask 3.1.3）以与容器
  `CMD` 完全相同的 `python -m drill.server` 启动，`/api/health` 200、页面与静态资源 200；
- `python scripts/self_test.py` 全量 **5 场景 124/124 断言通过**（原 4 场景 73 项无回归，
  新增队列场景 51 项；含真实子进程、真实文件损坏/缺库、真实重启与移库持久化）；
- 对常驻 `http://localhost:8000`（默认 `./data` 卷目录）执行
  `python scripts/self_test.py --base-url ...`：**14/14 通过**（含新增队列预览/折叠/下载）；
- 对常驻服务做了一次人工脚本走查（10 条队列 → 预览计数 2 到账/4 未到账/2 冲突 →
  预览后真实上报 `walk-pending-1` → 下载文件自动剔除该条、仅剩 3 条 → 新名单直接下载），
  产物在交付环境 `/tmp/queue-verify/artifacts/`；
- jsdom 24 加载真实页面与 `app.js` 的队列交互冒烟 **25/25 通过、0 页面脚本错误**
  （覆盖页面内上报触发的预览后入账与下载重核）；
- `node --check drill/static/app.js` 通过；`python -m py_compile` 全部模块通过；
  docker-compose.yml 通过 YAML 解析与引用路径核对，Dockerfile 的 `COPY drill /app/drill`
  自动包含新模块，无需改 Compose。

**未完成 / 受限项（如实说明）**

- 本沙箱**没有安装 Docker/containerd，也没有 `/var/run/docker.sock` 或 root**，因此未能在此
  环境实际执行 `docker compose up --build`；Compose/Dockerfile 已做静态核对，应用用与容器
  `CMD` 完全相同的 `python -m drill.server`（同版本 Python 3.11 + 锁定 Flask 3.1.3）验证。
  在有 Docker 的机器上应先 `docker compose up --build -d`，打开 http://localhost:8000 ，
  再跑 `python scripts/self_test.py --base-url http://localhost:8000`
  （在线冒烟现含队列段；移库+重启的完整断言用默认自托管模式）。
- jsdom 队列交互驱动脚本保存在交付环境的临时目录（`/tmp/queue-verify/jsdom_queue_ui.js`，
  依赖临时安装的 jsdom 24），未作为仓库脚本提交；仓库内可重复回归以 `scripts/self_test.py`
  场景 5 为准（仅依赖标准库 + Flask）。
- 未做浏览器真机（Chrome/Firefox）视觉回归；页面逻辑由 jsdom 交互冒烟覆盖。
- 演练页使用 Flask 内置多线程服务器（定位为本地演练）；未引入 gunicorn/uWSGI 与鉴权，
  如需长期运行可在 compose 中覆盖 `command` 并自行加反向代理/认证。
- 队列核对面向演练规模（≤100 条/次、全量读两库）；未做分页/异步任务/审计落库，
  核对结果不写控制面（设计上就是对只读台账的一次性值班核对）。
