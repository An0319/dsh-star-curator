"""D8 star db path resolver (P8 global move / M8 unique state root).

Canonical location: ${DSH_HOME}/d8-star/star_ledger.db  (DSH_HOME defaults to ~/.dsh)
Resolution order (与 lib/index.mjs resolveDbPath 同一口径):
  explicit arg > $D8_STAR_DB > global path (if it exists) > workspace copy (if it exists) > global path
State root = dirname(db_path()) —— 保险箱/备份/旁文件都从它派生（M8）。

This keeps the star ledger a single personal-global asset across every workspace,
while letting first-run builds fall back to the in-workspace path.
"""
import os

HERE = os.path.dirname(os.path.abspath(__file__))


def dsh_home():
    h = os.environ.get("DSH_HOME")
    if h:
        return h
    return os.path.join(os.path.expanduser("~"), ".dsh")


def global_db_path():
    return os.path.join(dsh_home(), "d8-star", "star_ledger.db")


def workspace_root():
    """源码布局：<工作区>/D8 星策/dbpath.py → 工作区 = dirname(HERE)；可用 DSH_WORKSPACE 覆盖。"""
    w = os.environ.get("DSH_WORKSPACE")
    if w:
        return os.path.abspath(w)
    return os.path.dirname(HERE)


def workspace_db_path():
    return os.path.join(workspace_root(), "D8 星策", "star_ledger.db")


def db_path(explicit=None):
    if explicit:
        return explicit
    env = os.environ.get("D8_STAR_DB")
    if env:
        return env
    g = global_db_path()
    if os.path.exists(g):
        return g
    ws = workspace_db_path()
    if os.path.exists(ws):
        return ws
    return g


def state_root(db=None):
    """M8 唯一状态根：库所在目录（保险箱 secret.vault / 备份 / 旁文件都落在这里）。"""
    return os.path.dirname(os.path.abspath(db_path(db)))
