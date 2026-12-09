# 会后回访 · 双屏沟通工具（题 178-4 修复交付）

会后复盘员按短语检索曾经发出的表达并向搭档屏引用。原页面只按文字选中（同文两条记录会串线）、
快速改查会被先前的慢响应顶回、更正到达后焦点丢失，且一次性渲染数千条结果。本工程在附件
0-1 交付（`build.py` + `lab.py` + `src/`，6,000 条合成 `archive.json`）基础上修复历史表达
检索与引用，交付**可重建源码（`src/`）与双方可用的发布版（`dist/`）**。

零第三方运行时依赖：后端只用 Python 3.12 标准库，前端是原生 ES Module（无构建步骤，
`build.py` 仅做 src→dist 同步）。

## 1. 修复对照（题面要求 → 实现）

| 题面要求 | 原缺陷 | 修复方式 |
| --- | --- | --- |
| 两块屏冷开都不应取得复盘资料 | 进入页面即加载历史数据 | 模块初始只画外壳；`/archive-status`、`/archive-search`、`/archive-correction`、`/archive.json` 仅在本人显式点击后请求；搭档屏 `/?peer` 全程不发起任何 `/archive-*` 请求（T1 实测 0 请求） |
| 先查「喝水」立即改查「请等」，旧结果不得回来顶掉现查 | 有 `serial` 自增但响应回来后从不比对序号 | 每次检索递增序号并 `AbortController.abort()` 上一次请求；响应回来先校验序号，过期（含附件注入的 240ms「喝水」慢响应）一律丢弃（T3） |
| 相同文字的两次确认仍是两条记录 | 列表按文字渲染、选中语义含糊 | 选中、引用、刷新全部按**事件编号 id**（EV-1042 / EV-2042 各自独立），同文互不串线（T2） |
| 引用应带事件编号、当次有效文本和版号 | 引用只是拼字符串 | 引用快照含 `id`、`text`（当次有效文本）、`version`、`at`、完整更正链 `revisions` 与送出时间，经 `BroadcastChannel('archive-references')` 同帧送达两屏（T4） |
| 更正前的原文可查看 | 原文无入口 | 选中详情与引用卡片均展示完整更正链，如 `喝水 → 温水 → 常温水`（T4/T5） |
| 选中期间新更正到达，焦点仍能操作同一事件 | 更正后仅重绘列表，选中态丢失 | 焦点只存 `selectedId`；更正按 id 就地更新 `store`/列表/详情，焦点不丢、可继续引用（T5） |
| 新引用送达「常温水」，此前送出的「温水」仍可核回 | 引用与当前行耦合 | 每次引用都是**不可变快照**；已送出的 v2「温水」卡片不被后续更正改写，新引用才带 v3「常温水」（T5，搭档屏两卡并存） |
| 宽词命中 5,996 条，末项实际可打开 | 分页切片渲染，跳页成本高 | 定高 48px 虚拟滚动：spacer 撑出完整高度，仅挂载视口 ±6 行；「末项」一键滚到 EV-5999 并真实挂载、可点选（T6） |
| 390×844 下首次可选 ≤350ms，整个查看期间最多挂载 80 条 | 全量 DOM 渲染 | 最新实测首次可选 **25.4ms**（预算 350ms）；滚动全程挂载峰值 **20 条**（硬上限 80，断言 `mountedMax ≤ 80`） |
| 交付双方收到的引用和对应原记录 | 无核对 | T7 逐条把搭档屏引用映射回服务端原记录，并核对快照版本（v2）与服务端现态（v3）并存正确 |

## 2. 目录结构

```
.
├── src/                    # 可重建源码
│   ├── index.html          # 静态外壳 + 390px 视口样式（虚拟列表定高 48px）
│   ├── app.js              # 修复版应用：序号护栏/abort、id 选中、快照引用、虚拟化
│   └── archive.json        # 6,000 条合成记录（附件原样，EV-3042 初始为 温水 v2）
├── dist/                   # 发布版：python build.py 从 src 同步（双方直接使用）
├── lab.py                  # 本地/容器服务器（标准库）：附件全部端点 + 延迟注入 + /healthz
├── build.py                # 重建：src → dist
├── Dockerfile              # 一键镜像（python:3.12-slim，无第三方依赖）
├── docker-compose.yml      # 一键启动，映射 8080，带 healthcheck
├── scripts/run-local.sh    # 本地一键启动（自动用 /opt/python-3.12/bin/python3）
├── verify/
│   ├── run-checks.mjs      # Playwright 端到端验证（390×844，26 项断言，出报告）
│   └── package.json
└── reports/                # 验证产物：verification-report.json、验证报告.md、截图、请求日志
```

## 3. 本地启动

无需测试账号 / 登录：两屏是同一浏览器会话中的两个页面，数据均为虚构合成记录。

```bash
# 方式一：一键脚本（先 build.py 同步 dist，再起服务，默认 127.0.0.1:8080）
bash scripts/run-local.sh
# 自定义端口：PORT=9000 bash scripts/run-local.sh

# 方式二：与附件复现入口完全一致的两条命令
python build.py            # 重建网页（src → dist）
python lab.py dist         # 随机端口并打印地址；也可 python lab.py dist --host 0.0.0.0 --port 8080
```

打开方式（同一浏览器会话内两个标签页，BroadcastChannel 才能互通）：

- 本人回看屏：`http://127.0.0.1:8080/`
- 搭档屏：`http://127.0.0.1:8080/?peer`

操作路径：打开历史记录 → 输入短语 → 查找 → 点选结果条目（按事件编号）→ 引用所选表达；
搭档屏实时出现引用卡片。「接收一条更正」触发附件内置的 EV-3042 更正（温水 v2 → 常温水 v3，
重复点击幂等）。

### Docker / Compose 一键启动

```bash
docker compose up --build
# 本人屏 http://localhost:8080/ ；搭档屏 http://localhost:8080/?peer
```

容器内执行 `python lab.py dist --host 0.0.0.0 --port 8080`，自带 `/healthz` 健康检查。

## 4. 本地开发与验证

```bash
# 改完 src/ 后重建发布版
python build.py

# 端到端验证（使用容器预装的全局 Playwright + Chromium，无需 npm install）
node verify/run-checks.mjs
# 复用已启动的服务器：LAB_URL=http://127.0.0.1:8080 node verify/run-checks.mjs
```

验证套件在 **390×844 Chromium**、全新 BrowserContext（无存储预置）中驱动同一上下文的两个
页面，覆盖 7 个场景 26 项断言：

| 场景 | 核对内容 |
| --- | --- |
| T1 | 双屏冷开 0 个 `/archive-*`/`archive.json` 请求，外壳正常 |
| T2 | 「喝水」3 条命中；EV-1042/EV-2042 同文两条按 id 独立选中 |
| T3 | 喝水（240ms 慢响应）→ 立即请等；现查先生效，慢响应返回后不回顶 |
| T4 | 选中 EV-3042 并引用；引用含编号/当次文本/版号/更正链，两屏快照一致 |
| T5 | 更正期间焦点保持；新引用 v3 常温水、旧 v2 温水快照可核回；更正幂等 |
| T6 | 宽词 5,996 条；首次可选 ≤350ms；挂载峰值 ≤80；末项 EV-5999 可打开 |
| T7 | 搭档引用逐条对应服务端原记录；快照版本与服务端现态并存正确 |

### 最近一次实际验证结论（本工作区已执行）

`node verify/run-checks.mjs` 实测：**26/26 项断言全部通过**，无浏览器控制台错误；
5,996 条结果集首次可选 **约 20ms**（阈值 350ms；多次重复运行区间 19.8–32.4ms），
整个滚动查看期间实际挂载结果条目峰值 **20 条**（上限 80）。完整数据见
`reports/verification-report.json`、`reports/验证报告.md`，关键界面见
`reports/screenshots/`（T1 冷开、T3 竞态、T5 双版本引用、T6 末项等）。

## 5. 服务端接口（保持附件语义）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/archive-status` | 复盘资料记录数（6,000） |
| GET | `/archive-search?q=` | 按 `current` + 历史版本 `revisions` 命中；`q=喝水` 注入 240ms 延迟 |
| POST | `/archive-correction` | EV-3042 由温水 v2 更正为常温水 v3，仅升级一次（幂等） |
| GET | `/healthz` | 健康检查（新增，不改变题面行为） |
| GET/POST | `/release` `/received` `/submit` 等 | 附件原有实验端点，原样保留 |

所有响应带 `Cache-Control: no-store`；`--log` 可输出请求计时 JSONL（验证套件用于记录
实际等待与取得的资源）。
