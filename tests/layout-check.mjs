#!/usr/bin/env node
/**
 * layout-check.mjs —— 断点与图形规范静态核对（D8-17-5 第 3、4 项）
 *
 * 这里做的是"CSS 契约"层面的机械核对：容器查询是否按 1000/760 两档存在、
 * 每档是否真的会退化成单列（窄窗不塌的前提）、图标描边是否只有一种值。
 * 真实像素级目视仍由维护者在真机完成（D8-17-6），本测试不冒充目视。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'client.js'), 'utf8');

let pass = 0;
let fail = 0;
const ok = (name, cond, hint) => {
  if (cond) { pass += 1; console.log(`PASS  ${name}`); }
  else { fail += 1; console.log(`FAIL  ${name}${hint ? ' :: ' + hint : ''}`); }
};

/* ---------- 断点：只有 1000 / 760 两档 ---------- */
const widths = [...src.matchAll(/@container dsh-workbench \(max-width:(\d+)px\)/g)].map((m) => m[1]);
const uniq = [...new Set(widths)].sort((a, b) => b - a);
ok('容器查询只有 1000 / 760 两档', uniq.join(',') === '1000,760', uniq.join(','));

/* ---------- 1000px：主从两栏收窄，但不塌 ---------- */
const i1000 = src.indexOf('@container dsh-workbench (max-width:1000px){');
ok('存在 1000px 档', i1000 > 0);
const blk1000 = i1000 > 0 ? src.slice(i1000, i1000 + 400) : '';
ok('1000px 档收窄主从栏（minmax(240px,32%)）', blk1000.includes('minmax(240px,32%)'), blk1000.slice(0, 120));

/* ---------- 760px：退化成单列 + 详情/列表互斥 ---------- */
const i760 = src.indexOf('@container dsh-workbench (max-width:760px){.w-page-header');
ok('存在 760px 档', i760 > 0);
const blk760 = i760 > 0 ? src.slice(i760, i760 + 900) : '';
ok('760px 档主从改单列（.w-split{display:block）', blk760.includes('.w-split{display:block'), blk760.slice(0, 120));
ok('760px 档未选中时不渲染详情', blk760.includes('.w-split[data-selected=false]>.w-detail{display:none}'));
ok('760px 档选中时隐藏列表', blk760.includes('.w-split[data-selected=true]>.w-master{display:none}'));
ok('760px 档显示返回按钮', blk760.includes('.w-back{display:inline-flex'));

/* ---------- 行内徽标：窄窗允许换行，不挤名字 ---------- */
ok('行头允许换行', src.includes('.dshw .w-row-head{flex-wrap:wrap;row-gap:6px}'));
ok('徽标组不参与压缩', src.includes('.gs-row-tags{display:inline-flex;align-items:center;gap:6px;flex:none'));

/* ---------- 滚动位置保险：点选行不得把列表打回顶部（维护者 2026-12-23 报的 bug） ---------- */
ok('主从列表容器记录滚动位置', src.includes("onScroll: (e) => { if (e && e.currentTarget) scrollRef.current = e.currentTarget.scrollTop; }"));
ok('重挂后恢复滚动位置', src.includes('if (el && scrollRef.current > 0 && el.scrollTop !== scrollRef.current) el.scrollTop = scrollRef.current'));
ok('行组件 LedgerRow 定义在 StarsPage 之外（稳定类型，避免整列卸载重挂）',
  src.indexOf('function LedgerRow') > 0 && src.indexOf('function LedgerRow') < src.indexOf('function StarsPage'));

/* ---------- 图标描边：全包只有一种值，且等于套件标准 1.75 ----------
 * v0.4.23（12-30）：正式 Logo「B 书签星」按品牌规范是描边 2（与 icon.svg 一致），单独校验；其余图标仍守 1.75。 */
const brandM = src.match(/function BrandMark\([\s\S]*?\n    \}/);
ok('BrandMark 存在且描边 2（与 icon.svg 一致）', !!brandM && /strokeWidth:\s*2\b/.test(brandM[0]));
const strokes = [...src.replace(brandM ? brandM[0] : '', '').matchAll(/strokeWidth:\s*([\d.]+)/g)].map((m) => m[1]);
ok('图标描边值唯一', new Set(strokes).size === 1, strokes.join('/'));
ok('图标描边 = 1.75（与 workbench 套件一致）', strokes.every((v) => v === '1.75'), strokes.join('/'));

/* ---------- 焦点环：统一走官方焦点色，不再各写一套 ---------- */
ok('焦点环统一使用 --dsw-focus-ring-color', src.includes('outline:2px solid var(--dsw-focus-ring-color, var(--w-accent, currentColor))') || src.includes('outline:2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))'));
ok('焦点环不再用浅色下仅 2.13:1 的 border-selected', !src.includes('outline:2px solid var(--dsw-alias-border-selected'));
ok('焦点环不再用浅色下仅 2.28:1 的 state-success-primary', !src.includes('outline:2px solid var(--dsw-alias-state-success-primary'));

console.log(`\n== LAYOUT ${fail === 0 ? 'OK' : 'BROKEN'} :: ${pass}/${pass + fail} ==`);
process.exit(fail === 0 ? 0 : 1);
