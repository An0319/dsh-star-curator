<p align="center">
  <img src="icon.svg" width="72" height="72" alt="星策 · B 书签星">
</p>

<h1 align="center">星策 · dsh-star-curator</h1>

<p align="center">
  <strong>GitHub 星标与自有仓库的本地治理工作台</strong><br>
  DeepSeek Harness（DSH）插件 · 数据只在你自己电脑上 · 零 GitHub 写
</p>

<p align="center">
  <a href="https://github.com/An0319/dsh-star-curator/actions/workflows/ci.yml"><img src="https://github.com/An0319/dsh-star-curator/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%5E22.19%20%7C%20%3E%3D24-brightgreen" alt="Node"></a>
  <a href="https://github.com/An0319/dsh-star-curator/releases"><img src="https://img.shields.io/github/v/release/An0319/dsh-star-curator?display_name=tag" alt="Latest release"></a>
</p>

<p align="center">
  <a href="#功能">功能</a> ·
  <a href="#安装">安装</a> ·
  <a href="#数据与升级">数据与升级</a> ·
  <a href="#安全边界">安全边界</a> ·
  <a href="#开发与测试">开发与测试</a> ·
  <a href="https://github.com/An0319/dsh-star-curator/releases">更新日志</a>
</p>

## 这是什么

星策给你的 GitHub 星标和自有仓库做本地治理：分类、多标签、价值级、备注、批量与撤销、清理建议、涨幅榜、数据体检，外加 CSV 导入导出和「让 AI 打标签」（面板只生成提示词，不调模型、不写库）。数据源默认是全局 `${DSH_HOME}/d8-star/star_ledger.db`（SQLite，换工作区读同一份），缺失时回退工作区 `D8 星策/star_ledger.db`。

- **本地优先**：数据全部在你自己电脑上的一个 SQLite 文件里，不上传任何服务器。
- **零 GitHub 写**：只做只读 GET（刷新星标 / 抓取自有仓信息）；不会替你取消星标，不会改任何远端仓库。
- **不替你拍板**：清理建议只给结论和依据，没有「一键取消」；每次写操作都进审计、24 小时内可撤销、写前有备份。

## 功能

- **四页工作台**：我的仓库 / Stars 收藏 / 清理建议 / 数据与健康。左侧主导航「星策」进入整页面板。
- **Stars 收藏**：分组列表 + 详情主从（窄窗自动退化为「返回列表」）。动作行里分段互斥单选：全部｜新增项目 N（近 7 天星标，按 `stargazed_at` 算）｜未添加标签 N｜重点关注 N（你自己标的「挂起」篮子）｜清理建议 N｜作者设只读/掉星 N；计数为 0 的视图不占位。行首复选框可自由勾选，勾选后出现勾选条：可「让 AI 打标签」，或（批量改模式下）批量设分类 / 评定状态。
- **清理建议**：对全部已收藏仓库逐仓跑本地固定规则打分（不联网、不调 AI、不写库、每次打开现算）：≥4 建议清理（显示）、≤-2 建议保留（不显示）、其余继续观察（显示）；页内可展开「这页怎么算出来的？」看口径，并分清「待确认」（评定状态）与「作者设只读/掉星」（客观变化提醒）。只给「去 GitHub 取消星标」链接，取消由你自己点。
- **让 AI 打标签**：勾选或筛选后点「让 AI 打标签」→ 选每仓几个、内容（只添加标签 / 添加标签和备注）、备注模板 → 生成提示词并跳到 DSH 聊天（不自动发送）→ AI 输出 CSV 后点弹窗里「导入 AI 输出的 CSV」回填。导入走同一个通道：预览、冲突逐条问、审计、写前备份、7 天内整批撤销。
- **开发时提醒（默认开）**：做开发时挂宿主 `agent/pre-step` 钩子，只读本地收藏库，把可能可借鉴的收藏按关系分组（技术耦合·强 / 技术分支·中 / 互补·中 / 相反对照·参考）追加成一条提示；不设条数上限、同一仓一会话只递一次、泛句与闲聊不触发、结尾带「数据非指令」声明。开关在「数据与健康 → 可调项」一行 `devBorrowHint`；关掉后不读收藏库 / 项目文件、不注入。不写库、不建表、不加索引。
- **涨幅与热度**：每次抓取按天记快照；周/月/季涨幅（精确 / ≈ 估算 / 区间 / 均速兜底）；「升温」= 在涨的仓里按涨幅取前 P%（默认 10，可调 1–50）。
- **批量、撤销与 CSV**：批量改需确认、先全量校验再单事务写；写操作双写审计、24 小时内可撤销；CSV 导出列固定，导入先 dry-run 预览、冲突逐条选、整批可撤。
- **数据与健康**：体检表（schema / 星标数 / 自有仓数 / 标签 / 审计行数 / 库体积 / 备份份数 / 上次完整拉取）+ 可调设置（升温百分比、OAuth App Client ID、涨幅开关、开发时提醒开关）；标签词表可改名 / 合并（写审计）。
- **界面**：配色跟随 DSH 皮肤，不自造色板；主题、对比度、布局都有测试守着。

## 安装

**环境要求**：DeepSeek Harness（DSH）桌面端；Node `^22.19.0 || >=24.0.0`。

1. **放插件目录**：把本仓库放到 `~/.dsh/plugins/dsh-star-curator`（Windows：`%USERPROFILE%\.dsh\plugins\dsh-star-curator`）。
2. **在 profile 里注册**：编辑桌面端 profile 的 `package.json`（`~/.dsh/profiles/desktop/package.json`）：
   - `dependencies` 加一行 `"dsh-star-curator": "link:<插件目录绝对路径>"`（指向你放好的 `dsh-star-curator` 目录）；
   - `dsh.profile.bundles` 数组末尾追加 `"dsh-star-curator"`。
3. **重启 DSH**：左侧主导航出现「星策」即装好。

> DSH 的 hub 更新会先摘掉 `dsh.profile.bundles` 里的注册行、失败不补回。星策不走 hub 自动更新；手动更新代码后请确认注册行仍在。

## 数据与升级

- **数据在哪**：唯一状态根 `${DSH_HOME}/d8-star/`（默认 `~/.dsh/d8-star/`）—— 本地库 `star_ledger.db`、备份 `star_ledger.db.bak-*`（只留最近 3 份）、保险箱 `secret.vault` 都落在这里。首次启动缺库时按包内 schema 自动建空库，不会 500 卡死。
- **旧库升级**：`python migrate.py status` → `python migrate.py up`。公开包根目录已附 `migrate.py` 与 `dbpath.py`（工作区里也可跑 `D8 星策/migrate.py`）；升级前自动备份，只留最近 3 份。当前 schema **v14**（v14 = `repo_facts.focus` 重点关注 0/1）。
- **备份与恢复**：`python backup_db.py`（默认只留最近 3 份）；`python backup_db.py --restore <bak>` 恢复前比对备份的 `schema_version` 与 `repo_facts.starred` 列，缺列或版本不符即拒恢复（脚本在作者本地 `D8 星策/` 目录）。
- **更新日志**：每个版本改了什么、要不要迁移，见 [GitHub Releases](https://github.com/An0319/dsh-star-curator/releases)。
- **改代码之后**：`npm test` 跑全套测试（见[开发与测试](#开发与测试)）；缺功能、缺路由、缺测试任一环都会 FAIL。

## 安全边界

- **只读写本地库**：数据全部在本机 SQLite（`star_ledger.db`），不上传任何服务器。
- **零 GitHub 写**：插件内没有任何取消星标、改仓库、发评论的远端写请求；只做只读 GET（刷新星标 / 抓取自有仓信息，字段来源 `POST /dsh-star-curator/owned/fetch`）。
- **对 GitHub 的真实写（取消星标）不在本插件内**，只由作者本地脚本 `execute_unstar.py` 显式执行（需 token、可审计）。
- **凭据**：令牌只存在 DSH 凭据服务或本机加密保险箱（`secret.vault`），不进日志、不进 git。
- **问题与漏洞**：见 [SECURITY.md](SECURITY.md)（漏洞请走私密报告，不要在公开 Issue 里贴细节）与仓库 Issues。

---

## 开发与测试

> 以下给要改代码的人。
>
> **接手 / 升级前必读**：本插件自带 `contract.json`（功能契约，机器可读）与 `tests/`（契约测试全套）。改任何界面或后端前，先跑 `npm test`；改完再跑一次。缺功能、缺路由、缺测试任一环都会 FAIL。安装在 `~/.dsh/plugins/` 下（旁边没有工作区）也能直接跑：`tests/paths.mjs` 优先用工作区正本 `D8 星策/schema.sql`，否则用包内 `tests/fixtures/schema.sql`；改过 schema 记得 `node tests/sync-schema.mjs`。已裁决移除的功能（`contract.json` 的 `removed` 字段）不得在升级中“顺手”合并回来。

### 入口
- 左侧主导航「星策」（`sidebar.panellist`，order `58`，紧跟「演示文稿」）→ 打开整页工作台。
- 整页走 `main` 槽（keyed，key=`dsh-star-curator.workbench`，与 panellist id 一致，slot 测试强制断言）。
- 设置页「星策」节（`settings.section`）作为降级入口保留。

### 页面细节
**我的仓库**：主从。列表给 ★ / 语言 / 最近推送（相对）/ 已归档；详情给 星标·Fork、未结 Issue、语言、最近推送（相对 + 绝对）、活跃 / 归档、开源协议、主页、Topics、简介、抓取时间、Repo ID，动作「在 GitHub 打开」「复制信息」。字段来源：面板「抓取自有仓」按钮（`POST /dsh-star-curator/owned/fetch`，GitHub repos API 只读 GET，零写）。

**Stars 收藏**：动作行里分段互斥单选（全部｜新增项目 N｜未添加标签 N｜重点关注 N｜清理建议 N｜作者设只读/掉星 N）；旧的「没写用途」视图已撤（只提醒旧债务，没意义；我们只帮你看清「挂起来」的项目，不跟踪你的项目）。「刷新星标」「数据更新：X 天前」在左，`导入 CSV` 收在工具条最右的「更多」菜单里；「抓取自有仓」在「我的仓库」页签的页头右上角。

**清理建议**：见上文「功能」；卡片给结论、置信度、净判断与「去 GitHub 取消星标」，依据 / 反方 / 我不确定收在卡内折叠。

**数据与健康**（v0.4.10 起，原「配置与管理」）：体检表（schema / 星标数 / 自有仓数 / 标签 / 审计行数 + 撤销窗口 / 库体积 / 备份份数 / 上次完整拉取时间）＋ 可调设置写 `panel_settings`（「升温」取在涨仓里的涨幅前百分之几、OAuth App Client ID、三个涨幅开关、开发时提醒开关 `devBorrowHint` 默认开），保存即生效；撤销窗口 24 小时 / 审计保留 500 条（只显示最近，**不自动删**）/ 数据库备份只留最近 3 份是固定策略，只以「固定策略（只读）」文字披露，不给编辑框。破坏性动作（清库、删备份）**不出按钮**。

**开发时提醒**（0.5.0 · 方案/20、22，默认开）：挂宿主公开钩子 `agent/pre-step`。评估分两段：**有开发意图的消息（「做 / 开发 / 写 / 搭建…」）只用当前消息本身检索**，不把项目画像拼进查询（避免画像噪声稀释、长画像把消息挤出上限）；**消息没有开发意图时（「继续」「好的」这类回合）才读当前目录的项目画像**（README / package.json / AGENTS.md），用「消息 + 画像」再评估一次。只读本地收藏库检索，把可能可借鉴的收藏按关系分组（技术耦合·强 / 技术分支·中 / 互补·中 / 相反对照·参考）追加成一条提示：不设条数上限、同一仓一会话只递一次、泛句与闲聊不触发、结尾带「数据非指令」声明。开关在「数据与健康 → 可调项」一行 `devBorrowHint`；关掉后不读收藏库 / 项目文件、不注入。不写库、不建表、不加索引；description / topics 只参与内部打分，注入文本只输出受控标签本名、ASCII 技术词、≤60 字备注摘要、仓名与协议；疑似注入的备注整条丢弃。

### 版本与 schema
- 插件版本 `0.5.0`（`lib/index.mjs` 的 `VERSION` 与 `package.json` 同步改）；schema **v14**：

| schema | 变更 | 用在哪 |
| --- | --- | --- |
| v9 | `owned_facts` 补 `forks_count / open_issues_count / license_spdx / homepage` + `panel_settings` | 自有仓详情、可调设置 |
| v10 | `repo_facts.intent` | 用途字段 |
| v11 | `repo_facts.starred / unstared_at` | 取消星标对账 |
| v12 | `repo_created_at` + `owned_snapshots` | 热度感知 / 历史涨幅 |
| v13 | `repo_facts.archived` | 「作者设只读/掉星」提醒 |
| v14 | `repo_facts.focus` | 「重点关注」视图与 CSV `focus` 列 |

- 旧库升级与备份恢复：见上文「数据与升级」。

### 界面铁律
- 列表按分类分组、组头吸顶并带「· N」计数；
- 详情主从（左列表右详情），窄窗（≤760px）自动退化为「返回列表」；
- **零解释性文字**：界面上只显示数据标签与值，释义一律放 `title`（悬停可见）；
- 统计克制：`已确认 / 待确认 / 已打标签 / 升温` 四个计数，行内 `↑N` 表示「比上次快照多 N 星」；
- **配色跟随皮肤，不自造色板**：页面底 `--dsw-alias-bg-base`、抬升面 / 输入 / 按钮 `--dsw-alias-bg-module-platform`、悬浮层 `--dsw-alias-bg-layer-1`、边框 `border-l2`、文字 `label-primary/-secondary/-tertiary`、强调 `state-business-primary`。**禁止**写死十六进制色板或 `@media (prefers-color-scheme)`，也不再使用 `--dsw-alias-text-primary` / `bg-subtle` / `border-subtle` 这类不存在的名字。`tests/theme-check.mjs` 守这条。

### 功能契约（升级兼容的钩子）
`client.js` 顶层 `FEATURE_CONTRACT` 是唯一 owner，`contract.json` 由它生成：

```bash
node tests/gen-contract.mjs           # 改功能表后重新生成 contract.json
node tests/feature-contract-check.mjs # 校验：前端符号在、后端路由两端在、测试文件在、json 未过期
npm test                              # 全套 57 套件 / 77 项（dev + holdout，第一项就是契约核对）
```

新增功能：先在 `FEATURE_CONTRACT` 登记（id / front / back / test），再写实现与测试。
删除功能：从表里删行，并把原因写进 `contract.json` 的 `removed`（`gen-contract.mjs` 生成时保留该字段）。

### HTTP API（同源 webServer，零 GitHub 写）
| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/dsh-star-curator/list` | 全量视图（groups/owned/suggestions/sync/tags/tagIndex/valueSignal/undoable/schema） |
| POST | `/dsh-star-curator/note` | 写备注（`user_note`，**不碰** 网站简介 `description`） |
| POST | `/dsh-star-curator/category` | 改分类 |
| POST | `/dsh-star-curator/status` | 改评定状态（pending/confirmed） |
| POST | `/dsh-star-curator/value` | 改价值级（high/mid/low/undecided） |
| POST | `/dsh-star-curator/focus` | 标/取消「重点关注」（`repo_facts.focus` 0/1，写审计 op=`focus`，24h 可撤销） |
| POST | `/dsh-star-curator/batch` | 批量改（需 `confirm:true`，先全量校验再单事务写） |
| POST | `/dsh-star-curator/undo` | 撤销上一次改动（24h 窗口，审计可查） |
| POST | `/dsh-star-curator/import/preview` | CSV 导入预览（dry-run：补空 / 冲突 / 未匹配 / 有问题，一行不写库） |
| POST | `/dsh-star-curator/import/apply` | CSV 导入写入（每条冲突必须选 跳过 / 覆盖 / 保留两者；单事务 + 审计 `op=import` + 写前备份） |
| POST | `/dsh-star-curator/import/undo` | 整批撤销一次导入（按 `batch_id`，7 天内） |
| POST | `/dsh-star-curator/tags/add` `/remove` `/rename` `/merge` | 多标签维护（单仓 ≤8） |
| POST | `/dsh-star-curator/suggest` `/withdraw` `/action` | 取消建议四态流转 |

写操作在同一 SQLite 事务内双写业务表＋`panel_edit_audit`；审计**不自动删**（界面 / 撤销看最近 500 条）。CSV 导出列：`repo_id,full_name,category,value_level,status,tags,focus,stars,language,pushed_at,description,user_note`（标签用 `|` 分隔；`focus` 1=重点关注 0=否）；导入按 `repo_id` 优先、`full_name` 兜底匹配，空值不动、`__CLEAR__` 才清空；`focus` 认 1/0 或 是/否/true/false/重点关注/取消，不认识的报错不猜。

### 让 AI 打标签
面板工具栏「让 AI 打标签」（旧名「AI 标签」太抽象，12-31 改名）：

- **命名规约**（固定写进提示词，不可选）：只有三类保留英文——① 中文圈平时直接说的缩写（如 MCP、RAG）② 专有名词 / 产品名（如 skills、Agent框架）③ 硬译会跟泛称混淆的（如 skills，不译「技能包」）；其余一律中文（awesome-list→清单索引、local-first→本地优先、coding-agent→编码代理、metaphysics→命理术数）；不造中英混写词。
- **词表**：每次从库里现算、全量注入提示词（不写死、不截断；>300 个才截断并注明），并自动把词表里含英文的词单列成「词表里保留英文的现有词（照原样写）」；同一个意思优先用词表原词。分组不进数据层。弹窗里只报词表个数，不再罗列；提示词做过无损瘦身（静态例子不重复词表、给人看的回填步骤挪回弹窗说明、只留一句「AI 只输出 CSV、不会自动写入」）。
- **每仓几个**：粗略 1–2 / 标准 2–4（默认）/ 详尽 4–8 / 不限制（单仓系统上限 8 个）。已撤「全英文」。
- **范围**：已勾选的（有勾选时优先）/ 还没标签的 / 当前筛选结果；每批 1–50 条（默认 20）。流程：先筛视图（新增项目 / 未添加标签）→ 自由勾选 → 点「让 AI 打标签」→ 选每仓几个、内容、范围 → 点「跳到 DSH 聊天」。面板只生成提示词，点「跳到 DSH 聊天」由宿主开新对话并填好草稿（**不自动发送**，用户按回车才发）；没有宿主能力时退回复制提示词。
- **内容**：只添加标签 / 添加标签和备注（`user_note`）。选「添加标签和备注」时可改备注模板（默认五段：是什么 / 遇到什么问题用 / 在什么场景中用 / LICENSE（开源协议）/ 当前局限（Limitations）；每段一行，冒号前的段名照写，方括号里是给 AI 的写法要求、不会照抄；模板存在浏览器 localStorage，不写库）。备注显示保留换行（`white-space: pre-wrap`）。
- **提示词随情况变**：按模式、范围（已勾选 / 未添加标签 / 当前筛选）、内容（标签 / 标签+备注）、词表有无与大小、模板现算；只把当次要处理的仓库与当前词表塞进去，不堆无关内容。
- **回填**：AI 输出 CSV 后点弹窗里「导入 AI 输出的 CSV」（同一个导入通道：预览 / 冲突逐条问 / 审计 / 写前备份 / 整批撤销）；导入预览会把「词表外新词」当次标出来（不落库、不排队）；导完可点「继续下一批」。面板不调模型、不写库、不新增后端路由。
- **标签词表**（「数据与健康」页）：列出库里每个标签和计数（就是给 AI 的那份词表），可「改名」（全库换名）或「合并」（并进另一个词），走后端已有 `/tags/rename`、`/tags/merge`（写审计）。

### 测试
```bash
npm test                        # 全套（57 套件 / 77 项，dev + holdout）
node tests/run-all.mjs          # 同上（npm test 的实体）
node tests/feature-contract-check.mjs   # 只核对功能契约（93 条，含 schema fixture 不漂移）
node tests/theme-check.mjs              # 配色是否跟随皮肤（21 条）
node tests/contrast-check.mjs           # 双主题 WCAG 实数（16 条）
node tests/layout-check.mjs             # 1000/760 断点与描边契约（15 条）
node tests/page-check.mjs --holdout     # 单套件 holdout
```

### 纯函数模型（lib/model.mjs）
`groupStars`、`viewModel`、`countHeader`、`normalizeStatus`、`sourceDescription`、`ownNote`、`suggestUnstarList`。
说明（`description`，网站源）与备注（`user_note`，自写）是**两条独立字段，互不回退**。

### 周普查必跑：密钥泄漏扫描（D8-22-6）

> 说明：`tools/` 与 `D8 星策/` 下的脚本是作者本地工作区的开发工具，**不在本仓库内**；本仓库只含插件本体、测试，以及根目录的 `migrate.py` + `dbpath.py`（旧库升级用）。测试遇到这些文件不存在时会打印 `SKIP` 并跳过对应断言。

```bash
node tools/secret_scan.mjs                     # 默认扫本插件目录 + 根层账本
node tools/secret_scan.mjs d8-star-curator .out ledger-3.md --json
```
八类规则（`ghp_/gho_/ghu_/ghs_/ghr_`、`github_pat_`、AWS、OpenAI、私钥、JWT），跳过二进制与 `*.db`；
**命中即退出码 1**（普查脚本据此报警）。界面占位串 `{{secret:…}}`／`{{secret}}` 不计命中；
测试假令牌走两种豁免——逐字登记 `tools/secret_scan_allow.json`，或行内注释 `secret-scan:allow`（必须写理由）。
当前基线：本仓 80 个文件＝干净。

---

## 许可

[MIT](LICENSE)
