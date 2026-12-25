#!/usr/bin/env node
/**
 * contrast-check.mjs —— 双主题对比度门禁（D8-17-5 第 2 项）
 *
 * 不靠目测、不靠截图取色：直接解析 DSH 官方 token 正本
 * `@deepseek-ai/dsh-client-ui-theme/src/styles/design-platform.css`，
 * 按 CSS 变量链（alias → static）算 WCAG 对比度，浅色/深色两套各算一遍。
 *
 * 判定标准：
 *  - 文字：≥ 4.5:1（小字号 AA）
 *  - 承担信息的 UI 组件（状态描边、焦点环）：≥ 3:1（AA 非文字）
 *
 * 注意：官方 token 在浅色下 `state-warn-primary` 只有 2.15:1、`border-selected` 2.13:1，
 * 所以预警徽标改成"填充淡色 + 描边用分隔线"，焦点环统一用官方 `:focus-visible` 的
 * business-primary（浅色 4.23:1 / 深色 7.83:1）；这两条都不再作为"靠 1px 色线传达信息"的存在。
 *
 * 若 token 文件不存在（换机器/换安装路径），本测试输出 SKIP 并注明原因，不伪装成通过。
 * 可用环境变量 DSH_THEME_CSS 指定别的路径。
 */
import { readFileSync, existsSync } from 'node:fs';

const CANDIDATES = [
  process.env.DSH_THEME_CSS,
  'C:/C Drive Application Storage Location/Deepseek Harness/resources/app/dsh/node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles/design-platform.css',
  'C:/Program Files/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles/design-platform.css',
].filter(Boolean);

const cssPath = CANDIDATES.find((p) => existsSync(p));
if (!cssPath) {
  console.log('== CONTRAST SKIPPED :: 未找到官方 token 文件（design-platform.css），未做对比度实测 ==');
  process.exit(0);
}

const css = readFileSync(cssPath, 'utf8');

/* ---------- 解析：取全部同名块并依序合并（浅色 alias 在第 2 个 body{}，深色在第 2 个 dark 块） ---------- */
const blocksOf = (selector) => {
  const out = [];
  const re = new RegExp(selector.replace(/[[\]]/g, '\\$&') + '\\s*\\{', 'g');
  let m;
  while ((m = re.exec(css))) {
    const s = css.indexOf('{', m.index);
    const e = css.indexOf('\n}', s);
    if (e > s) out.push(css.slice(s + 1, e));
  }
  return out;
};
const pick = (txt) => {
  const o = {};
  for (const m of txt.matchAll(/(--dsw-[a-z0-9-]+)\s*:\s*([^;]+);/g)) o[m[1]] = m[2].trim();
  return o;
};
const staticMap = pick(blocksOf('body').join('\n'));
const lightMap = Object.assign({}, staticMap, pick(blocksOf('body').join('\n')));
const darkMap = Object.assign({}, lightMap, pick(blocksOf('body[data-ds-dark-theme]').join('\n')));

/* ---------- 颜色解析（支持 var() 链、#rrggbb、rgb()/rgba()） ---------- */
const parseColor = (v, depth = 0) => {
  if (v == null || depth > 10) return null;
  const s = String(v).trim();
  const mm = s.match(/^var\(\s*(--[a-z0-9-]+)\s*(?:,\s*(.+))?\)$/s);
  if (mm) {
    const key = mm[1];
    const map = parseColor.map;
    if (map[key] != null) return parseColor(map[key], depth + 1);
    return mm[2] ? parseColor(mm[2], depth + 1) : null;
  }
  const hex = s.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return { rgb: [n >> 16 & 255, n >> 8 & 255, n & 255], a: 1 };
  }
  const rgba = s.match(/^rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:[ ,/]+([\d.]+))?/i);
  if (rgba) return { rgb: [+rgba[1], +rgba[2], +rgba[3]], a: rgba[4] === undefined ? 1 : +rgba[4] };
  return null;
};
const resolve = (name, map) => { parseColor.map = map; return parseColor(map[name] ?? name); };

/* ---------- WCAG ---------- */
const blend = (fg, bg) => fg.rgb.map((c, i) => Math.round(c * fg.a + bg.rgb[i] * (1 - fg.a)));
const lum = (rgb) => {
  const f = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
};
const ratio = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

/* ---------- 星策实际用到的配对（改样式就要同步这张表） ---------- */
const TEXT = 4.5;
const UI = 3;
const PAIRS = [
  ['正文 label-primary / 页面底 bg-base', '--dsw-alias-label-primary', '--dsw-alias-bg-base', TEXT],
  ['次要 label-secondary / 页面底', '--dsw-alias-label-secondary', '--dsw-alias-bg-base', TEXT],
  ['次要 label-secondary / 抬升面 module-platform', '--dsw-alias-label-secondary', '--dsw-alias-bg-module-platform', TEXT],
  ['正文 / 抬升面（按钮/字段/徽标底）', '--dsw-alias-label-primary', '--dsw-alias-bg-module-platform', TEXT],
  ['正文 / 悬浮层 layer-1（sheet/dialog）', '--dsw-alias-label-primary', '--dsw-alias-bg-layer-1', TEXT],
  ['正文 / 行悬停 interactive-bg-hover（叠在页面底上）', '--dsw-alias-label-primary', '--dsw-alias-interactive-bg-hover', TEXT, '--dsw-alias-bg-base'],
  ['升温徽标描边 business-primary / 页面底', '--dsw-alias-state-business-primary', '--dsw-alias-bg-base', UI],
  ['焦点环 business-primary / 页面底（官方 :focus-visible 同色）', '--dsw-alias-state-business-primary', '--dsw-alias-bg-base', UI],
];

let pass = 0;
let fail = 0;
const rows = [];
for (const [label, fgName, bgName, need, underName] of PAIRS) {
  for (const [themeName, map] of [['浅色', lightMap], ['深色', darkMap]]) {
    const fg = resolve(fgName, map);
    const bg = resolve(bgName, map);
    if (!fg || !bg) {
      fail += 1;
      rows.push(`FAIL  ${themeName} ${label} :: 无法解析 ${!fg ? fgName : bgName}`);
      continue;
    }
    // 半透明色必须叠在它真实的底板之上（深色主题的行悬停是 rgba(255,255,255,.08)，叠白底会算出假数据）
    const under = resolve(underName || '--dsw-alias-bg-base', map);
    const underSolid = under && under.a >= 1 ? under : { rgb: [255, 255, 255], a: 1 };
    const bgSolid = bg.a >= 1 ? bg : { rgb: blend(bg, underSolid), a: 1 };
    const fgSolid = fg.a >= 1 ? fg : { rgb: blend(fg, bgSolid), a: 1 };
    const r = ratio(fgSolid.rgb, bgSolid.rgb);
    const ok = r >= need;
    if (ok) pass += 1; else fail += 1;
    rows.push(`${ok ? 'PASS' : 'FAIL'}  ${themeName} ${r.toFixed(2)}:1 (需 ≥${need}) ${label}`);
  }
}
rows.forEach((r) => console.log(r));
console.log(`\n== CONTRAST ${fail === 0 ? 'OK' : 'BROKEN'} :: ${pass}/${pass + fail} （token: ${cssPath.split('/').slice(-3).join('/')}）==`);
process.exit(fail === 0 ? 0 : 1);
