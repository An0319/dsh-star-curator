/**
 * D8-11-6 parity 执行器：用 lib/suggest.mjs 对给定 sqlite 执行 open/withdraw 序列，
 * 输出与 Python suggest_unstar 可直接对比的结果数组（JSON）。
 *   node tests/parity-run.mjs <dbPath> <opsJsonPath>
 */
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SUG = await import(pathToFileURL(join(HERE, '..', 'lib', 'suggest.mjs')).href)
const db = new DatabaseSync(process.argv[2])
const ops = JSON.parse(readFileSync(process.argv[3], 'utf8'))
const out = []
for (const o of ops) {
  try {
    let r
    if (o.op === 'open') r = SUG.open(db, o.repo, o.reason)
    else if (o.op === 'withdraw') r = SUG.act(db, { fullName: o.repo }, 'withdraw')
    else throw Object.assign(new Error('bad op'), { code: 2 })
    out.push({ op: o.op, ok: true, status: r.status })
  } catch (e) {
    out.push({ op: o.op, ok: false, code: e.code || null })
  }
}
db.close()
process.stdout.write(JSON.stringify(out))
