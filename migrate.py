#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""D8-8 (R5) schema_version 迁移纪律：版本化、逐步事务、迁移前备份、坏库/过新库只读降级。

用法：
  python migrate.py status [--db PATH]
  python migrate.py up     [--db PATH]

纪律：
- 唯一版本源 = schema_version 表（单行 INTEGER）。
- 每次升级 = MIGRATIONS[from_version] 一个函数，负责把结构推进到 from+1，单步事务提交。
- 批量升级前强制备份整库（*.bak-<时间戳>，默认只留最近 3 份，与 backup_db.py 同口径），备份失败则不动库。
- 版本 > 代码所需 / 缺 schema_version / 打不开 / 完整性失败 -> 只读降级（read_only=True），绝不改库。
"""
import argparse
import datetime
import glob
import os
import re
import sqlite3
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
import dbpath
DB = dbpath.db_path()
REQUIRED_VERSION = 14
BACKUP_KEEP = 3  # 与 backup_db.DEFAULT_KEEP 同口径：升级前备份只留最近 3 份


# from_version -> callable(con)。随新版本增加登记。
def _m2_to_3(con):
    """v2 -> v3：repo_facts 补展示列（P1：description/topics/stargazers_count + 可编辑 user_note）。"""
    for stmt in (
        "ALTER TABLE repo_facts ADD COLUMN description TEXT",
        "ALTER TABLE repo_facts ADD COLUMN topics TEXT",
        "ALTER TABLE repo_facts ADD COLUMN stargazers_count INTEGER",
        "ALTER TABLE repo_facts ADD COLUMN user_note TEXT",
        "ALTER TABLE repo_facts ADD COLUMN note_updated_at TEXT",
    ):
        con.execute(stmt)


MIGRATIONS = {2: _m2_to_3}


def _m3_to_4(con):
    """v3 -> v4：新增 owned_facts（个人仓库）＋ unstar_suggestions（取消建议事件表）。"""
    con.execute(
        "CREATE TABLE owned_facts ("
        "  repo_id INTEGER PRIMARY KEY,"
        "  full_name TEXT NOT NULL UNIQUE,"
        "  visibility TEXT NOT NULL DEFAULT 'public',"
        "  description TEXT,"
        "  topics TEXT,"
        "  stargazers_count INTEGER,"
        "  fetched_at TEXT,"
        "  source TEXT,"
        "  created_at TEXT NOT NULL DEFAULT (datetime('now')),"
        "  updated_at TEXT NOT NULL DEFAULT (datetime('now'))"
        ")")
    con.execute(
        "CREATE TABLE unstar_suggestions ("
        "  id INTEGER PRIMARY KEY AUTOINCREMENT,"
        "  repo_id INTEGER NOT NULL,"
        "  full_name TEXT,"
        "  reason TEXT NOT NULL,"
        "  status TEXT NOT NULL DEFAULT 'proposed'"
        "    CHECK (status IN ('proposed','agreed','postponed','kept','resolved')),"
        "  actor TEXT,"
        "  note TEXT,"
        "  created_at TEXT NOT NULL DEFAULT (datetime('now')),"
        "  updated_at TEXT NOT NULL DEFAULT (datetime('now')),"
        "  resolved_at TEXT"
        ")")
    con.execute(
        "CREATE UNIQUE INDEX idx_unstar_open ON unstar_suggestions(repo_id)"
        "  WHERE status IN ('proposed','agreed','postponed')")
    con.execute("CREATE INDEX idx_unstar_status ON unstar_suggestions(status)")


MIGRATIONS[3] = _m3_to_4

def _m4_to_5(con):
    """v4 -> v5（V1.1 UI）：repo_facts 补 language/pushed_at；新增 panel_edit_audit。"""
    con.execute("ALTER TABLE repo_facts ADD COLUMN language TEXT")
    con.execute("ALTER TABLE repo_facts ADD COLUMN pushed_at TEXT")
    con.execute(
        "CREATE TABLE panel_edit_audit ("
        "  id INTEGER PRIMARY KEY AUTOINCREMENT,"
        "  ts TEXT NOT NULL DEFAULT (datetime('now')),"
        "  field TEXT NOT NULL,"
        "  repo_id INTEGER NOT NULL,"
        "  value TEXT,"
        "  actor TEXT"
        ")")


MIGRATIONS[4] = _m4_to_5


def _m5_to_6(con):
    """v5 -> v6（V1.2 · 7-A）：审计可撤销（op/batch_id/before_json/after_json）＋价值雷达快照表。"""
    cols = {r[1] for r in con.execute("PRAGMA table_info(panel_edit_audit)").fetchall()}
    for name, decl in (
        ("op", "TEXT"),
        ("batch_id", "TEXT"),
        ("before_json", "TEXT"),
        ("after_json", "TEXT"),
    ):
        if name not in cols:
            con.execute("ALTER TABLE panel_edit_audit ADD COLUMN %s %s" % (name, decl))
    con.execute(
        "CREATE TABLE IF NOT EXISTS star_snapshots ("
        "  repo_id INTEGER NOT NULL,"
        "  taken_at TEXT NOT NULL,"
        "  stars INTEGER,"
        "  forks INTEGER,"
        "  language TEXT,"
        "  pushed_at TEXT,"
        "  PRIMARY KEY (repo_id, taken_at)"
        ")")
    con.execute("CREATE INDEX IF NOT EXISTS idx_snapshots_taken ON star_snapshots(taken_at)")
    # 基线快照：把当前已知的星数/语言/推送时间落成第一层，
    # 这样下次 refresh 之后雷达就能算增量（否则要等两次刷新才有数据）。
    base_at = datetime.datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
    con.execute(
        "INSERT OR IGNORE INTO star_snapshots(repo_id,taken_at,stars,forks,language,pushed_at) "
        "SELECT repo_id,?,stargazers_count,NULL,language,pushed_at FROM repo_facts",
        (base_at,))


MIGRATIONS[5] = _m5_to_6


def _m6_to_7(con):
    """v6 -> v7（V1.3 · 7-E）：用户标签表 repo_tags；owned_facts 补富字段。"""
    con.execute(
        "CREATE TABLE IF NOT EXISTS repo_tags ("
        "  repo_id INTEGER NOT NULL,"
        "  tag TEXT NOT NULL CHECK(length(tag) BETWEEN 1 AND 24),"
        "  source TEXT,"
        "  created_at TEXT NOT NULL DEFAULT (datetime('now')),"
        "  PRIMARY KEY (repo_id, tag)"
        ")")
    con.execute("CREATE INDEX IF NOT EXISTS idx_repo_tags_tag ON repo_tags(tag)")
    cols = {r[1] for r in con.execute("PRAGMA table_info(owned_facts)").fetchall()}
    for name, decl in (
        ("language", "TEXT"),
        ("pushed_at", "TEXT"),
        ("archived", "INTEGER DEFAULT 0"),
    ):
        if name not in cols:
            con.execute("ALTER TABLE owned_facts ADD COLUMN %s %s" % (name, decl))


MIGRATIONS[6] = _m6_to_7


def _m7_to_8(con):
    """v7 -> v8（7-D 整体验收）：value_level 不留 NULL。

    V1.1 从没写过这一列，真库 129 行里 128 行是 NULL。界面「价值」控件因此没有任何选中项，
    统计与筛选也拿不到确定语义；统一落 'undecided'，与 lib/edit.mjs 的 VALUE_LEVELS 对齐。
    """
    con.execute("UPDATE repo_facts SET value_level='undecided' "
                "WHERE value_level IS NULL OR value_level=''")
    con.execute("UPDATE repo_facts SET category='待评定' WHERE category IS NULL OR category=''")


MIGRATIONS[7] = _m7_to_8


def _m8_to_9(con):
    """v8 -> v9（D8-18-10 诉求 4/5）：owned_facts 补 4 列 + panel_settings 表。

    诉求 4「我的仓库信息贫瘠」：补 forks/open issues/协议/主页四列，面板详情才有料可展示。
    诉求 5「配置与管理页能调什么」：新建 panel_settings（键值表），把涨星阈值、撤销窗口、
    备份保留份数变成真可调项，而不是一页只读的命令清单。
    """
    cols = {r[1] for r in con.execute("PRAGMA table_info(owned_facts)").fetchall()}
    for name, ddl in (("forks_count", "INTEGER"),
                      ("open_issues_count", "INTEGER"),
                      ("license_spdx", "TEXT"),
                      ("homepage", "TEXT")):
        if name not in cols:
            con.execute("ALTER TABLE owned_facts ADD COLUMN %s %s" % (name, ddl))
    con.execute("CREATE TABLE IF NOT EXISTS panel_settings ("
                "key TEXT PRIMARY KEY, value TEXT NOT NULL, "
                "updated_at TEXT NOT NULL DEFAULT (datetime('now')))")


MIGRATIONS[8] = _m8_to_9


def _now_tag():
    return datetime.datetime.now().strftime("%Y%m%d-%H%M%S")


def current_version(con):
    row = con.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'").fetchone()
    if not row:
        return None
    r = con.execute("SELECT version FROM schema_version").fetchone()
    return int(r[0]) if r else None


def status(db=None):
    db = db or DB
    info = {"db": db, "exists": os.path.exists(db), "required": REQUIRED_VERSION}
    if not info["exists"]:
        info.update({"ok": False, "reason": "db not found", "read_only": True})
        return info
    try:
        con = sqlite3.connect(db)
        try:
            integ = con.execute("PRAGMA integrity_check").fetchone()[0]
            v = current_version(con)
        finally:
            con.close()
        info.update({"version": v, "integrity": integ})
        if integ != "ok":
            info.update({"ok": False, "reason": "integrity_check=%s" % integ, "read_only": True})
        elif v is None:
            info.update({"ok": False, "reason": "no schema_version table", "read_only": True})
        elif v > REQUIRED_VERSION:
            info.update({"ok": False, "reason": "db newer than code (v%d > v%d)" % (v, REQUIRED_VERSION),
                         "read_only": True})
        else:
            info.update({"ok": True, "pending": list(range(v, REQUIRED_VERSION)), "read_only": False})
        return info
    except Exception as e:
        info.update({"ok": False, "reason": "connect/integrity error: %s" % e, "read_only": True})
        return info


def _prune_backups(db, keep=BACKUP_KEEP):
    """升级前备份与 backup_db.py 同一保留口径：只留最近 keep 份（排除 -shm/-wal 旁文件）。"""
    pattern = db + ".bak-*"
    items = [p for p in glob.glob(pattern) if not re.search(r"-(shm|wal)$", p, re.I)]
    items.sort(key=os.path.getmtime)
    removed = []
    while len(items) > max(1, keep):
        victim = items.pop(0)
        try:
            os.remove(victim)
            removed.append(victim)
        except OSError:
            pass
    return removed


def _backup(db):
    """升级前整库备份：用 sqlite3 backup API（WAL 安全），与 backup_db.py 同口径。"""
    dst = db + ".bak-" + _now_tag()
    src = sqlite3.connect(db)
    out = sqlite3.connect(dst)
    try:
        src.backup(out)
    finally:
        out.close()
        src.close()
    _prune_backups(db, BACKUP_KEEP)
    return dst


def up(db=None):
    db = db or DB
    st = status(db)
    if not st.get("ok"):
        return {"ok": False, "degraded": True, "read_only": True, "reason": st.get("reason")}
    pending = st.get("pending") or []
    if not pending:
        return {"ok": True, "changed": False, "version": st.get("version"),
                "note": "already at required version"}
    try:
        bk = _backup(db)
    except Exception as e:
        return {"ok": False, "degraded": True, "read_only": True,
                "reason": "backup failed: %s" % e}
    con = sqlite3.connect(db)
    try:
        con.execute("PRAGMA foreign_keys = ON")
        for frm in pending:
            fn = MIGRATIONS.get(frm)
            if fn is None:
                raise RuntimeError("no migration registered from v%d" % frm)
            con.execute("BEGIN")
            fn(con)
            con.execute("UPDATE schema_version SET version = ?", (frm + 1,))
            con.execute("COMMIT")
        con.close()
        return {"ok": True, "changed": True, "from": st.get("version"),
                "to": REQUIRED_VERSION, "backup": bk}
    except Exception as e:
        try:
            con.execute("ROLLBACK")
        except Exception:
            pass
        con.close()
        return {"ok": False, "degraded": True, "read_only": True,
                "reason": "migration failed: %s" % e, "backup": bk}


def _m9_to_10(con):
    """v9 -> v10（D8-20-2）：repo_facts 补 intent（「我打算拿它做什么」）。

    为什么这列比"再加几个字段"重要：129 条备注全是「做什么：…」这种客观描述，
    没有一行写着"我当初为什么收它、要用在哪"。没有意图就没有判断依据，所以复核永远推不动。
    列可空、不设默认值——"没想到用途"本身就是一种合法状态，不该被默认值抹平。
    """
    cols = {r[1] for r in con.execute("PRAGMA table_info(repo_facts)").fetchall()}
    if "intent" not in cols:
        con.execute("ALTER TABLE repo_facts ADD COLUMN intent TEXT")


MIGRATIONS[9] = _m9_to_10


def _m10_to_11(con):
    """v10 -> v11（D8-22-2）：repo_facts 补 starred / unstared_at（取消 star 要对账）。

    为什么必须落列而不是删行：以前刷新只 upsert 新增与更新，"这次没拉到"的仓库
    连痕迹都不留，收藏页数字刷了也不动（2026-12-24 实证：xianyu110/clawbot 已取消，
    库里仍占 129 条中的一条）。改法：保留行（备注/标签/意图都在），只把 starred
    置 0 并记时间——重新点回 star 时 upsert 会把 starred 复位成 1，等于可逆操作。
    """
    cols = {r[1] for r in con.execute("PRAGMA table_info(repo_facts)").fetchall()}
    if "starred" not in cols:
        con.execute("ALTER TABLE repo_facts ADD COLUMN starred INTEGER NOT NULL DEFAULT 1")
    if "unstared_at" not in cols:
        con.execute("ALTER TABLE repo_facts ADD COLUMN unstared_at TEXT")


MIGRATIONS[10] = _m10_to_11


def _m11_to_12(con):
    """v11 -> v12（v0.4.21 热度感知/历史涨幅）：仓库创建时间 + 自有仓库快照表。

    为什么加 repo_created_at：没有历史 star 接口，「均速兜底」只能用
    当前 stars ÷ 仓库年龄；没有创建时间就算不出来。
    为什么加 owned_snapshots：自有仓原来不记快照，涨幅只能从打开开关那天开始积累。
    两张表都只增不改，旧列一个不动；老库升级后历史快照仍可用（star_snapshots 早就在记）。
    """
    cols = {r[1] for r in con.execute("PRAGMA table_info(repo_facts)").fetchall()}
    if "repo_created_at" not in cols:
        con.execute("ALTER TABLE repo_facts ADD COLUMN repo_created_at TEXT")
    ocols = {r[1] for r in con.execute("PRAGMA table_info(owned_facts)").fetchall()}
    if ocols and "repo_created_at" not in ocols:
        con.execute("ALTER TABLE owned_facts ADD COLUMN repo_created_at TEXT")
    con.execute("""CREATE TABLE IF NOT EXISTS owned_snapshots (
  repo_id    INTEGER NOT NULL,
  taken_at   TEXT    NOT NULL,
  stars      INTEGER,
  forks      INTEGER,
  pushed_at  TEXT,
  PRIMARY KEY (repo_id, taken_at)
)""")
    con.execute("CREATE INDEX IF NOT EXISTS idx_owned_snapshots_taken ON owned_snapshots(taken_at)")


MIGRATIONS[11] = _m11_to_12


def _m12_to_13(con):
    """v12 -> v13（v0.4.21 该一眼 v2）：repo_facts 补 archived（仓库是否被作者归档）。

    为什么加：v0.4.21 把「该一眼」从 90 天到期轮转改成事件驱动，归档是其中最重要的客观信号；
    以前 repo_facts 没有这列（只有 owned_facts 有），archived 永远读不到。
    只加列不改旧列，默认 0；下次刷新星标时由 star_fetch 写入真实值。
    """
    cols = {r[1] for r in con.execute("PRAGMA table_info(repo_facts)").fetchall()}
    if "archived" not in cols:
        con.execute("ALTER TABLE repo_facts ADD COLUMN archived INTEGER NOT NULL DEFAULT 0")


MIGRATIONS[12] = _m12_to_13


def _m13_to_14(con):
    """v13 -> v14（重点关注）：repo_facts 补 focus（0/1，默认 0）。

    为什么加：用户要能把自己标了「重点关注」的收藏单独看成一篮子（有明确用途、暂时挂起的项目），
    不靠猜、不跟踪别的项目——只是本地一个开关，写库走 /focus（审计 + 24h 撤销），导出导入 CSV 也带这一列。
    只加列不改旧列，默认 0（旧收藏一个都不会被自动标成重点关注）。
    """
    cols = {r[1] for r in con.execute("PRAGMA table_info(repo_facts)").fetchall()}
    if "focus" not in cols:
        con.execute("ALTER TABLE repo_facts ADD COLUMN focus INTEGER NOT NULL DEFAULT 0")


MIGRATIONS[13] = _m13_to_14


def main(argv=None):
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("status", "up"):
        p = sub.add_parser(name)
        p.add_argument("--db", default=DB)
    args = ap.parse_args(argv)
    if args.cmd == "status":
        print(status(args.db))
        return 0
    r = up(args.db)
    print(r)
    return 0 if r.get("ok") else 3


if __name__ == "__main__":
    sys.exit(main())
