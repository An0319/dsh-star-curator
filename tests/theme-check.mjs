#!/usr/bin/env node
/**
 * theme-check.mjs —— 皮肤跟随检查（7-C 配色收口）
 *
 * 目的：星策面板不自己造色板，一律跟随用户当前 DSH 皮肤（light / dark / 第三方皮肤）。
 * 做法对照「记忆系统」（dsh-mnemon）：页面底 = --dsw-alias-bg-base，
 * 抬升面（卡片/输入/按钮/悬浮层）= --dsw-alias-bg-module-platform 或 --dsw-alias-bg-layer-1。
 *
 * 一旦有人把颜色改回写死的深色/浅色值，本测试直接红——防止升级时又把面板弄成"另一张脸"。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'client.js'), 'utf8');

let pass = 0;
let fail = 0;
const ok = (name, cond, hint) => {
  if (cond) {
    pass += 1;
    console.log(`PASS  ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL  ${name}${hint ? ' :: ' + hint : ''}`);
  }
};

const has = (needle) => src.includes(needle);

/* 1. 三个基础面必须映射到 dsw 别名（不允许指向 layer-* 当页面底色） */
ok('w-bg 跟随 --dsw-alias-bg-base', has('--w-bg:var(--dsw-alias-bg-base'),
  '页面底色必须用 bg-base，与「记忆系统」一致');
ok('w-soft 跟随 --dsw-alias-bg-module-platform', has('--w-soft:var(--dsw-alias-bg-module-platform'),
  '抬升面/输入/按钮用 module-platform');
ok('w-raised 跟随 --dsw-alias-bg-layer-1', has('--w-raised:var(--dsw-alias-bg-layer-1'),
  '悬浮层（sheet/dialog/选中段）用 layer-1');
ok('w-border 跟随 --dsw-alias-border-l2', has('--w-border:var(--dsw-alias-border-l2'));
ok('w-text 跟随 --dsw-alias-label-primary', has('--w-text:var(--dsw-alias-label-primary'));
ok('w-muted 跟随 --dsw-alias-label-secondary', has('--w-muted:var(--dsw-alias-label-secondary'));
ok('w-faint 跟随 --dsw-alias-label-tertiary', has('--w-faint:var(--dsw-alias-label-tertiary'));
ok('w-accent 优先跟随 --dsw-alias-state-business-primary',
  has('--w-accent:var(--dsw-alias-state-business-primary'));

/* 2. 页面根节点不得自绘 layer-* 当底色 */
ok('页面根 .gs-page 底色 = bg-base',
  has('.gs-page{position:relative;width:100%;height:100%;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base)'));
ok('整页容器 .dshw[data-main] 底色 = --w-bg',
  has('.dshw[data-main=true]{background:var(--w-bg)'));

/* 3. 禁止写死深/浅色板（曾经的坑：@media prefers-color-scheme 硬编码 Darcula 值） */
ok('无 prefers-color-scheme 硬编码色板', !has('prefers-color-scheme: dark){.gs-page{--gs-text:#'));
ok('gs-* 语义变量不再写死十六进制回退',
  !/\.gs-page\{--gs-text:var\(--dsw-alias-text-primary/.test(src),
  '旧代码误用 --dsw-alias-text-primary（真实名是 label-primary），回退色会盖掉皮肤');
ok('不再使用 --dsw-alias-bg-subtle / --dsw-alias-border-subtle 这类不存在的名字',
  !has('--dsw-alias-bg-subtle') && !has('--dsw-alias-border-subtle'));

/* 4. 关键控件走语义面 */
ok('按钮底 = --w-soft', has('justify-content:center;align-items:center;gap:7px;background:var(--w-soft)'));
ok('搜索框底 = --w-soft', has('min-width:0;flex:1;background:var(--w-soft)'));
ok('选中段底 = --w-raised', has('.dshw .gs-seg-on{background:var(--w-raised)'));
ok('悬浮层 sheet 在 .dshw 之外，必须直取 dsw 别名',
  has('.gs-sheet{width:min(1100px,96vw);height:min(90vh,900px);display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1)'));

/* 4b. 状态徽标：文字用正文色（浅色下状态色自身 <4.5:1），状态色只做描边/淡底 */
ok('升温徽标文字用正文色', has('.gs-badge-hot{border-color:var(--dsw-alias-state-business-primary);color:var(--gs-text)'));
ok('升温徽标底色用淡色叠加', has('background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent)'));
ok('预警徽标不再靠 1px 色线传达（浅色仅 2.15:1）',
  has('.gs-badge-warn{border-color:var(--gs-line);color:var(--gs-text);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 22%,transparent)}'));

/* 5. 唯一允许的固定色：遮罩与阴影（与皮肤无关） */
ok('遮罩仍用半透明黑', has('.gs-overlay{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.45)'));

console.log(`\n== THEME ${fail === 0 ? 'OK' : 'BROKEN'} :: ${pass}/${pass + fail} ==`);
process.exit(fail === 0 ? 0 : 1);
