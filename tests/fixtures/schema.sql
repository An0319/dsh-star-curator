-- =====================================================================
-- D8「星策」数据底座 schema（D8-1 草案 · 待维护者拍板终版）
-- 依据：D8-SQLite修订登记稿 R1–R9 ＋ 星策-立项与需求定案.md v2.0 §九
-- 目标：star_ledger.db（SQLite，WAL）；事实/草评物理分表；repo_id 不可变主键；
--       删除绑定 repo_id+revision_hash；同步状态机 fresh/stale/partial/error。
-- =====================================================================
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- R5：schema 版本纪律
CREATE TABLE schema_version (
  version INTEGER NOT NULL
);
INSERT INTO schema_version(version) VALUES (14);

-- R2：客观事实（唯一事实源）
CREATE TABLE repo_facts (
  repo_id       INTEGER PRIMARY KEY,               -- GitHub 数字 id，不可变主键
  full_name     TEXT    NOT NULL UNIQUE,            -- owner/name
  stargazed_at  TEXT,                               -- ISO8601
  category      TEXT,                               -- idea/插件/MCP/学习/工具/待评定
  value_level   TEXT    DEFAULT 'undecided',        -- 价值级：high/mid/low/undecided（缺省 undecided，不留 NULL）
  source        TEXT,                               -- 采集来源
  verified_at   TEXT,
  revision_hash TEXT,                               -- 内容版本哈希（R3 删除闸门绑定）
  description   TEXT,                               -- GitHub 原始简介（纯文本展示，绝不执行）
  topics        TEXT,                               -- JSON 数组字符串（GitHub topics）
  stargazers_count INTEGER,                         -- 收藏数（展示/价值参考）
  language      TEXT,                               -- 主语言（展示）
  pushed_at     TEXT,                               -- 最近推送时间（展示）
  archived      INTEGER NOT NULL DEFAULT 0,         -- v13：是否被作者归档（1=归档；该一眼 v2 信号）
  repo_created_at TEXT,                             -- v12：仓库创建时间（GitHub created_at；算均速用）
  user_note     TEXT,                               -- 维护者改写的一句话定位（优先展示；P1 可编辑）
  note_updated_at TEXT,                             -- user_note 最后修改时间
  intent        TEXT,                               -- D8-20-2：我打算拿它做什么（≤30 字，可空；收藏→待办的开关）
  focus         INTEGER NOT NULL DEFAULT 0,         -- v14：重点关注（1=用户自己标的「挂起」篮子；不进 GitHub，只是本地标记）
  starred       INTEGER NOT NULL DEFAULT 1,          -- D8-22-2：仍在星标集合里（0=已取消；行保留，可逆）
  unstared_at   TEXT,                               -- D8-22-2：取消 star 被对账到的时间（ISO8601）
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- R2：AI 草评，默认 pending；与事实物理分表
CREATE TABLE repo_reviews (
  repo_id       INTEGER NOT NULL,
  review        TEXT,
  review_status TEXT NOT NULL DEFAULT 'pending'     -- pending/confirmed/suggest_unstar
                CHECK (review_status IN ('pending','confirmed','suggest_unstar')),
  reviewer      TEXT,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (repo_id),
  FOREIGN KEY (repo_id) REFERENCES repo_facts(repo_id) ON DELETE CASCADE
);

-- R4：同步状态机；零召回即 error、不降级续跑
CREATE TABLE sync_state (
  scope      TEXT PRIMARY KEY,
  state      TEXT NOT NULL CHECK (state IN ('fresh','stale','partial','error')),
  last_ok_at TEXT,
  error      TEXT
);

CREATE INDEX idx_repo_facts_category ON repo_facts(category);
CREATE INDEX idx_repo_facts_revhash  ON repo_facts(revision_hash);
CREATE INDEX idx_repo_reviews_status ON repo_reviews(review_status);

-- D8-11-1（B1 D1/D2/D4）：个人仓库事实（维护者自己拥有的公开仓库；visibility 占位以兼容后期私有 token）
CREATE TABLE owned_facts (
  repo_id       INTEGER PRIMARY KEY,               -- GitHub 数字 id
  full_name     TEXT    NOT NULL UNIQUE,           -- owner/name
  visibility    TEXT    NOT NULL DEFAULT 'public',  -- public（私有留占位，后期接 token）
  description   TEXT,
  topics        TEXT,
  stargazers_count INTEGER,
  language      TEXT,                              -- v7：主语言
  pushed_at     TEXT,                              -- v7：最近推送
  repo_created_at TEXT,                            -- v12：仓库创建时间（GitHub created_at；算均速用）
  archived      INTEGER DEFAULT 0,                 -- v7：是否归档（1=归档）
  forks_count   INTEGER,                           -- v9：被 fork 次数
  open_issues_count INTEGER,                       -- v9：未结 issue 数
  license_spdx  TEXT,                              -- v9：协议（SPDX id）
  homepage      TEXT,                              -- v9：主页/文档
  fetched_at    TEXT,
  source        TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- D8-11-1（B1 D4/D6；B5-R2 D2′）：取消建议事件表（proposed/agreed/postponed/kept/resolved）
CREATE TABLE unstar_suggestions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id     INTEGER NOT NULL,
  full_name   TEXT,
  reason      TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'proposed'
              CHECK (status IN ('proposed','agreed','postponed','kept','resolved')),
  actor       TEXT,
  note        TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);

-- 一仓同时只允许一条“未结”建议（proposed/agreed/postponed）
CREATE UNIQUE INDEX idx_unstar_open ON unstar_suggestions(repo_id)
  WHERE status IN ('proposed','agreed','postponed');
CREATE INDEX idx_unstar_status ON unstar_suggestions(status);
-- D8-12（V1.1）：面板就地编辑审计（备注/分类），只记本地库写操作
CREATE TABLE panel_edit_audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         TEXT NOT NULL DEFAULT (datetime('now')),
  field      TEXT NOT NULL,
  repo_id    INTEGER NOT NULL,
  value      TEXT,
  actor      TEXT,
  op          TEXT,                      -- v6：note|category|status|value|batch_category|batch_status
  batch_id    TEXT,                      -- v6：批量同批标识（单条 NULL）
  before_json TEXT,                      -- v6：写前值（撤销凭据）
  after_json  TEXT                       -- v6：写后值
);

-- D8-14（V1.2 · 7-A）：v6 增列——审计升级为可撤销（op/batch_id/before/after）
-- 说明：v6 起新建库直接带下列列；v5 旧库由 migrate.py `_m5_to_6` 补齐（缺才加）。
--   op          : note|category|status|value|batch_category|batch_status
--   batch_id    : 批量操作的同一批标识（单条为 NULL）
--   before_json : 写前值（撤销凭据，JSON）
--   after_json  : 写后值（JSON）

-- D8-14（V1.2 · 7-A）：价值雷达基线快照（每次完整刷新记录一层，用于算增量）
CREATE TABLE star_snapshots (
  repo_id    INTEGER NOT NULL,
  taken_at   TEXT    NOT NULL,             -- ISO8601（UTC，秒级）
  stars      INTEGER,
  forks      INTEGER,
  language   TEXT,
  pushed_at  TEXT,
  PRIMARY KEY (repo_id, taken_at)
);

CREATE INDEX idx_snapshots_taken ON star_snapshots(taken_at);

-- v12（v0.4.21 热度感知/历史涨幅）：自有仓库快照（仅 ownedGrowth=1 时写入；与 star_snapshots 同构）
CREATE TABLE owned_snapshots (
  repo_id    INTEGER NOT NULL,
  taken_at   TEXT    NOT NULL,             -- ISO8601（UTC，秒级）
  stars      INTEGER,
  forks      INTEGER,
  pushed_at  TEXT,
  PRIMARY KEY (repo_id, taken_at)
);

CREATE INDEX idx_owned_snapshots_taken ON owned_snapshots(taken_at);

-- D8-15（V1.3 · 7-E）：用户标签（多值，与单选分类并存；用于"是什么/干什么用/什么场景"）
-- 用独立关系表而非 JSON 列：要能按标签反查、聚合计数、改名/合并批量重写。
CREATE TABLE repo_tags (
  repo_id    INTEGER NOT NULL,
  tag        TEXT    NOT NULL CHECK(length(tag) BETWEEN 1 AND 24),
  source     TEXT,                      -- user | ai | import
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (repo_id, tag)
);
CREATE INDEX idx_repo_tags_tag ON repo_tags(tag);

-- D8-18-10（诉求 4）：自有仓库富字段——面板详情要能看到「活得怎么样」，而不是只有一个名字
-- 说明：v9 的四列**已直接建进上面的 owned_facts CREATE TABLE**（全新库一步到位），
-- 旧库由 migrate.py 的 _m8_to_9 用 ALTER 补列；此处保留字段释义，避免两处漂移。
--   forks_count       INTEGER  派生认可度（被 fork 多少次）
--   open_issues_count INTEGER  维护活跃度（未结 issue 数）
--   license_spdx      TEXT     协议（GitHub 归一化后的 SPDX id，可空）
--   homepage          TEXT     主页/文档地址

-- D8-18-10（诉求 5）：面板可调项（键值表，写入口只在 POST /settings）
CREATE TABLE panel_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
