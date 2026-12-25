#!/usr/bin/env node
/**
 * sync-schema.mjs —— 把工作区正本 `D8 星策/schema.sql` 复制成包内 fixture。
 *
 * 为什么需要：测试要在"安装布局"（~/.dsh/plugins/...，旁边没有工作区）里也能跑，
 * 否则别人接手这个包时一句 `npm test` 全是 ENOENT——那等于契约只在我这台机器上成立。
 * fixture 是副本，正本永远在工作区；改完 schema 记得跑本脚本，feature-contract-check 会核对 sha。
 */
import { copyFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { WORKSPACE_SCHEMA, FIXTURE_SCHEMA } from './paths.mjs';

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 16);

if (!existsSync(WORKSPACE_SCHEMA)) {
  console.error('找不到工作区正本：' + WORKSPACE_SCHEMA);
  process.exit(1);
}
mkdirSync(dirname(FIXTURE_SCHEMA), { recursive: true });
copyFileSync(WORKSPACE_SCHEMA, FIXTURE_SCHEMA);
console.log('synced  ' + FIXTURE_SCHEMA + '  sha ' + sha(FIXTURE_SCHEMA));
