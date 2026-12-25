/**
 * dsh-star-curator — 待处理页辩证卡（D8-19-1）
 *
 * 存在的理由：原来的待处理项只有一段自由文本 reason，读的人不知道它是不是全部理由、
 * 有没有反方、有多硬。这里把「判断过程」也做成一等产物：结论 / 依据 / 最强反方 / 净判断。
 *
 * 三条硬约束（改代码先读这三条）：
 *   1. 纯函数：不联网、不读库、不看当前时间（now 必须由调用方传入），同一输入必须同一输出。
 *   2. 只用库里真实存在的字段：pushed_at / stargazers_count / description / topics /
 *      language / value_level / category / user_note / stargazed_at + star_snapshots。
 *      repo_facts 没有 archived、没有 forks_count —— 不要在这里假装有。
 *   3. 不写抽象名词：卡面上出现的每个词，都要能被「我说的是哪个数、哪天」回答。
 */

export const VERDICTS = ['clean', 'watch', 'keep']
export const CONFIDENCES = ['high', 'medium', 'low']
export const VERDICT_LABEL = { clean: '建议清理', watch: '继续观察', keep: '建议保留' }
export const CONFIDENCE_LABEL = { high: '高', medium: '中', low: '低' }

/** 卡面禁词：维护者明令不要抽象名词。测试会逐词检查。 */
export const ABSTRAIT = [
  '张力', '范式', '赋能', '势能', '底层逻辑', '抓手', '生态位', '认知负荷',
  '协同增益', '价值锚点', '飞轮', '护城河',
]

const DAY = 86400000
const VALUE_CN = { low: '低', mid: '中', medium: '中', high: '高', undecided: '未定' }

function dayOf(iso) {
  const t = iso ? Date.parse(iso) : NaN
  return Number.isFinite(t) ? t : null
}

/** 距今天数；未来时间戳按 0 处理（时钟漂移不制造负数天数）。 */
function daysSince(iso, now) {
  const t = dayOf(iso)
  if (t == null) return null
  return Math.max(0, Math.floor((now.getTime() - t) / DAY))
}

function ymd(iso) {
  const t = dayOf(iso)
  return t == null ? null : new Date(t).toISOString().slice(0, 10)
}

function clip(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

function hasText(s) {
  return s != null && String(s).trim() !== ''
}

/**
 * 库里的 user_note 有两种来路，必须分开看（2026-12-24 拿真库 129 个仓跑出来的）：
 *   - 自动摘要：以「是什么：」「简介：」「仓库简介：」开头，是刷新时抄下来的仓简介，不代表你看过；
 *   - 人工笔记：其余情况，说明你当时带着具体问题读过它。
 * 把自动摘要当成"你在意"的证据，会把 129 个仓里的 125 个全判成"建议保留"，建议表就废了。
 */
export function isHumanNote(note) {
  const t = hasText(note) ? String(note).trim() : ''
  if (!t) return false
  return !/^(是什么|简介|仓库简介)[：:]/.test(t)
}

/**
 * 生成一张辩证卡。
 * @param {{repo: object, snapshots?: object[], now: Date, starThreshold?: number}} input
 */
export function buildCard(input) {
  const repo = input && input.repo ? input.repo : {}
  const now = input && input.now instanceof Date ? input.now : new Date()
  const starThreshold = Number.isFinite(input && input.starThreshold) ? input.starThreshold : 5

  const days = daysSince(repo.pushed_at, now)
  const stars = Number.isFinite(repo.stargazers_count) ? repo.stargazers_count : null
  const value = String(repo.value_level || 'undecided')
  const anyNote = hasText(repo.user_note) ? clip(repo.user_note, 40) : null
  const note = isHumanNote(repo.user_note) ? anyNote : null
  const autoNote = anyNote && !note ? anyNote : null
  const hasDesc = hasText(repo.description)
  const hasTopics = hasText(repo.topics)
  const starAgeDays = daysSince(repo.stargazed_at, now)

  const snaps = (Array.isArray(input && input.snapshots) ? input.snapshots : [])
    .filter((s) => s && Number.isFinite(s.stars) && dayOf(s.taken_at) != null)
    .sort((a, b) => dayOf(a.taken_at) - dayOf(b.taken_at))
  const snapCount = snaps.length
  const first = snapCount ? snaps[0] : null
  const last = snapCount ? snaps[snapCount - 1] : null
  const delta = snapCount >= 2 ? last.stars - first.stars : null
  const spanDays = snapCount >= 2
    ? Math.max(1, Math.round((dayOf(last.taken_at) - dayOf(first.taken_at)) / DAY))
    : null

  // ---- 打分（每一条都能对应到上面某个数）----
  let score = 0
  if (days == null) score += 1
  else if (days > 730) score += 3
  else if (days > 365) score += 2
  else if (days > 180) score += 1
  else if (days <= 90) score -= 3
  else score -= 1

  // 库内价值标记是你自己/历次复盘打的分：标了 low 就是你的判断，权重给到 3（2026-12-24 真库：low 20 个 / mid 91 / high 18）
  if (value === 'low') score += 3
  else if (value === 'high') score -= 3
  if (note) score -= 3
  if (!hasDesc && !hasTopics && !autoNote) score += 1
  if (delta != null) {
    if (delta > 0 && (delta >= starThreshold || delta >= Math.max(1, first.stars) * 0.1)) score -= 2
    else if (delta <= 0) score += 1
  }
  if (starAgeDays != null && starAgeDays < 180) score -= 1

  let verdict = 'watch'
  if (score >= 4) verdict = 'clean'
  else if (score <= -2) verdict = 'keep'

  // ---- 依据（3–5 条事实行，每条必须带数字）----
  const evidence = []
  if (days == null) evidence.push('推送时间在库里是空的（0 条记录），没法判断它多久没动')
  else evidence.push('最后推送在 ' + ymd(repo.pushed_at) + '，距今 ' + days + ' 天')
  evidence.push(stars == null
    ? '星标数没抓到（0 次抓取），这一项按未知处理'
    : '星标 ' + stars + ' 个' + (starAgeDays == null
      ? '（收藏时间未知）'
      : '，收藏于 ' + ymd(repo.stargazed_at) + '（' + starAgeDays + ' 天前）'))
  if (delta == null) evidence.push('只有 ' + snapCount + ' 次快照，涨星趋势算不出来（至少要 2 次）')
  else evidence.push('近 ' + spanDays + ' 天星标 ' + (delta > 0 ? '+' : '') + delta + '（' + first.stars + ' → ' + last.stars + '）')
  evidence.push('库内价值标记：' + (VALUE_CN[value] || value) + '（分类 ' + (hasText(repo.category) ? '1 项：' + clip(repo.category, 8) : '0 项') + '）')
  if (hasDesc) evidence.push('简介写明用途（1 项）：' + clip(repo.description, 30))
  else if (hasTopics) evidence.push('只设了主题（1 项）：' + clip(repo.topics, 30))
  else if (autoNote) evidence.push('没写简介，库里这段用途是刷新时抄下来的（1 项）：' + autoNote)
  else evidence.push('仓库没写简介，也没设主题（0 项用途说明），只能靠名字猜')
  if (note) evidence.push('你在这个仓上留过笔记：' + note)

  // ---- 最强反方（一句，说清"为什么可能该留"）----
  let counter
  if (note) {
    counter = '你曾在这个仓上写下「' + note + '」，说明当时是带着具体问题看的，那个问题可能还会回来'
  } else if (days != null && days <= 90) {
    counter = '它 ' + days + ' 天前还在更新，项目是活的，你现在用不上不等于以后用不上'
  } else if (stars != null && stars >= 1000) {
    counter = stars + ' 个星标说明它被很多人依赖，删掉星标后下次找它要多花一步搜索'
  } else if (hasDesc || hasTopics || autoNote) {
    counter = '它的用途是对得上你收藏时的场景的，留着不占地方，删了要重新判断一次'
  } else {
    counter = (stars == null ? '星标数未知' : stars + ' 个星标') + '、'
      + (days == null ? '推送时间未知' : days + ' 天没更新')
      + '；真要留它的理由通常是"以后还要翻它的实现"，你记得任何一次想回去看它的场合就留着'
  }

  // ---- 净判断 + 我不确定的点 ----
  const head = VERDICT_LABEL[verdict]
  let tail
  if (verdict === 'clean') {
    tail = (days == null ? '推送时间不明' : days + ' 天没更新') + '、'
      + (stars == null ? '星标未知' : '星标 ' + stars + ' 且不涨')
      + '，留在建议表里只会让它变长'
  } else if (verdict === 'keep') {
    if (note) {
      tail = '你自己写过笔记，'
        + (delta == null
          ? '星标 ' + (stars == null ? '数未知' : stars + ' 个')
          : '近 ' + spanDays + ' 天星标 ' + (delta > 0 ? '+' + delta : String(delta)))
        + '，先别动'
    } else if (days != null && days <= 90) {
      tail = days + ' 天前还在推送、星标 ' + (stars == null ? '数未知' : stars + ' 个') + '，先别动'
    } else {
      tail = (value === 'high' ? '库内价值标记是高' : '这条两边都不算硬')
        + (delta == null ? '' : '，近 ' + spanDays + ' 天星标 ' + (delta > 0 ? '+' + delta : String(delta)))
        + '，先别动'
    }
  } else {
    tail = '证据两边都有：' + (days == null ? '推送时间不明' : days + ' 天没更新') + '，'
      + (delta == null ? '涨星算不出来' : '近 ' + spanDays + ' 天 ' + (delta > 0 ? '+' : '') + delta)
      + '，再攒一次快照再判'
  }
  const judgement = head + '：' + tail

  const uncertainParts = []
  if (snapCount < 2) uncertainParts.push('只有 ' + snapCount + ' 次快照，涨星趋势算不出来')
  if (!hasDesc && !hasTopics) uncertainParts.push('仓库没写简介与主题，用途只能从名字推')
  if (stars == null) uncertainParts.push('星标数没抓到')
  uncertainParts.push('我不知道你本地是不是还留着它的 clone，也不知道有没有别的笔记引用过它')
  const uncertain = uncertainParts.join('；')

  // ---- 置信度：看证据完整度，不看情绪 ----
  let confidence = 'high'
  if (snapCount < 2 || !hasDesc) confidence = 'medium'
  if ((snapCount < 2 && !hasDesc) || days == null || stars == null) confidence = 'low'

  return {
    repo_id: repo.repo_id != null ? Number(repo.repo_id) : null,
    full_name: repo.full_name || null,
    verdict,
    verdict_label: VERDICT_LABEL[verdict],
    confidence,
    confidence_label: CONFIDENCE_LABEL[confidence],
    score,
    evidence: evidence.slice(0, 5),
    counter,
    judgement,
    uncertain,
  }
}

/** 批量：给 /list 用。输入库行，输出与 RepoPage 同序的卡片。 */
export function buildCards(rows, snapshotsByRepo, now, starThreshold) {
  const map = snapshotsByRepo || {}
  return (Array.isArray(rows) ? rows : []).map((r) =>
    buildCard({
      repo: r,
      snapshots: map[r.repo_id] || map[String(r.repo_id)] || [],
      now,
      starThreshold,
    })
  )
}
