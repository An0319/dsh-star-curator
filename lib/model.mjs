/**
 * dsh-star-curator 面板数据模型（纯函数，零 I/O，零解释性文案）。
 * 把 star_ledger.db 的 facts+reviews 折叠成分组视图：
 *   groups[] = { category, label, count, header:"label · N", items: card[] }
 * card 只含数据字段（repo_id/full_name/category/value_level/status/revision_hash），
 * 不含任何 description/help/note 之类解释性文案（UI 铁律）。
 */

export const GROUP_ORDER = ['idea', '插件', 'MCP', '学习', '工具', '待评定']

export const GROUP_LABEL = {
  idea: 'idea 候选',
  插件: '插件候选',
  MCP: 'MCP 候选',
  学习: '学习资料',
  工具: '工具',
  待评定: '待评定',
}

export const STATUS_LABEL = {
  pending: '待确认',
  confirmed: '已确认',
  // D8-19-2（2026-12-24）：界面上不再有「建议取消」这个名号——库里的历史值统一按中性「待处理」显示
  suggest_unstar: '待处理',
}

// 卡片允许出现的键＝纯数据字段。
// D8-15 修订（维护者 2026-12-23）：**说明与备注彻底分开**——
//   `description` = 网站源描述（只读，来自 GitHub，不由 AI 改写）；
//   `user_note`   = 维护者自己写的内容（可空，默认空）。
// 旧字段 `note`（二者混成一个"优先序"显示字段）**已删除**，不再对外输出。
export const ALLOWED_CARD_KEYS = ['repo_id', 'full_name', 'category', 'value_level', 'status', 'revision_hash',
  'description', 'user_note', 'stars', 'language', 'pushed_at', 'topics',
  // v14：卡片还要带这几项，界面才筛得动 / 画得出——
  //   intent       「打算用来做什么」（详情里显示与编辑；以前只在 /list 查了却没进卡片，详情永远显示"还没写"）
  //   stargazed_at 星标时间（「新增项目」视图 = 近 7 天星标）
  //   focus        重点关注（1/0；用户自己标的「挂起」篮子）
  'intent', 'stargazed_at', 'focus']

export function normalizeStatus(s) {
  return STATUS_LABEL[s] || STATUS_LABEL.pending
}

export function countHeader(label, n) {
  return `${label} · ${n}`
}

export function isKnownCategory(c) {
  return Object.prototype.hasOwnProperty.call(GROUP_LABEL, c)
}

/** 说明（网站源描述）：原样返回，空则空串——不再回退到备注，避免两栏混为一谈。 */
export function sourceDescription(fact) {
  return fact && fact.description != null ? String(fact.description) : ''
}

/** 备注（维护者自写）：原样返回，空则空串——不再回退到说明。 */
export function ownNote(fact) {
  return fact && fact.user_note != null ? String(fact.user_note) : ''
}

export function parseTopics(t) {
  if (Array.isArray(t)) return t
  if (t == null || t === '') return []
  try { const a = JSON.parse(String(t)); return Array.isArray(a) ? a : [] } catch (e) { return [] }
}

export function toCard(fact, review) {
  const raw = review && review.review_status ? review.review_status : 'pending'
  return {
    repo_id: fact.repo_id,
    full_name: fact.full_name,
    category: fact.category || '待评定',
    value_level: fact.value_level || 'undecided',   // 缺省/空值统一落到 undecided（真库 v11 现值：high 18 / mid 91 / low 20，已无 NULL）→ 界面/统计才有确定语义
    status: normalizeStatus(raw),
    revision_hash: fact.revision_hash || '',
    description: sourceDescription(fact),
    user_note: ownNote(fact),
    stars: fact.stargazers_count != null ? Number(fact.stargazers_count) : null,
    language: fact.language != null ? String(fact.language) : '',
    pushed_at: fact.pushed_at != null ? String(fact.pushed_at) : '',
    topics: parseTopics(fact.topics),
    intent: fact.intent != null ? String(fact.intent) : '',
    stargazed_at: fact.stargazed_at != null ? String(fact.stargazed_at) : '',
    focus: Number(fact.focus) === 1 ? 1 : 0,
  }
}

export function groupStars(facts, reviews) {
  const revMap = new Map()
  for (const r of reviews || []) revMap.set(r.repo_id, r)

  const buckets = new Map()
  const ensure = (cat) => {
    if (!buckets.has(cat)) {
      buckets.set(cat, { category: cat, label: GROUP_LABEL[cat] || cat, count: 0, items: [] })
    }
    return buckets.get(cat)
  }
  for (const cat of GROUP_ORDER) ensure(cat)

  for (const f of facts || []) {
    const cat = isKnownCategory(f.category) ? f.category : '待评定'
    const g = ensure(cat)
    g.items.push(toCard(f, revMap.get(f.repo_id)))
    g.count += 1
  }

  const ordered = []
  for (const cat of GROUP_ORDER) ordered.push(buckets.get(cat))
  for (const [cat, g] of buckets) if (!GROUP_ORDER.includes(cat)) ordered.push(g)
  return ordered.filter((g) => g.count > 0)
}

// D8-10-4 (P4)：把 review_status==='suggest_unstar' 的仓抽出来（仓库名+理由+repo_id）。
// D8-19-2（2026-12-24）：viewModel 不再输出这一组——星标页不设「建议取消」标签，也不给任何建议动作；
// 这个纯函数保留，只为与 Python `D8 星策/suggest_unstar.py` 的语义对齐与回归用。
export function suggestUnstarList(facts, reviews) {
  const fmap = new Map()
  for (const f of facts || []) fmap.set(f.repo_id, f)
  const out = []
  for (const r of reviews || []) {
    if (r && r.review_status === 'suggest_unstar') {
      const f = fmap.get(r.repo_id) || {}
      out.push({ repo_id: r.repo_id, full_name: f.full_name || '', reason: r.review || '' })
    }
  }
  return out
}

export function viewModel({ facts, reviews, sync }) {
  const groups = groupStars(facts, reviews).map((g) => ({
    category: g.category,
    label: g.label,
    count: g.count,
    header: countHeader(g.label, g.count),
    items: g.items,
  }))
  const total = groups.reduce((n, g) => n + g.count, 0)
  return {
    title: '星策',
    total,
    sync: sync ? { state: sync.state || '', last_ok_at: sync.last_ok_at || '' } : null,
    groups,
  }
}
