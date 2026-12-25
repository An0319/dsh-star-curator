/**
 * paths.mjs —— 测试共用的路径解析
 *
 * 两种布局都要能跑：
 *  ① 源码布局：`<工作区>/dsh-star-curator/tests/` → schema 在 `<工作区>/D8 星策/schema.sql`
 *  ② 安装布局：`~/.dsh/plugins/dsh-star-curator/tests/` → 工作区不在旁边，改用包内 `fixtures/schema.sql`
 *
 * 包内 fixture 由 `node tests/sync-schema.mjs` 从源码同步；`feature-contract-check` 会核对两者 sha 一致，
 * 防止 fixture 悄悄过期。
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));

export const PACKAGE_ROOT = join(HERE, '..');
export const WORKSPACE_SCHEMA = join(HERE, '..', '..', 'D8 星策', 'schema.sql');
export const FIXTURE_SCHEMA = join(HERE, 'fixtures', 'schema.sql');

export function schemaPath() {
  if (existsSync(WORKSPACE_SCHEMA)) return WORKSPACE_SCHEMA;
  if (existsSync(FIXTURE_SCHEMA)) return FIXTURE_SCHEMA;
  throw new Error('找不到 schema.sql：工作区版与包内 fixtures 都不存在，先跑 node tests/sync-schema.mjs');
}

export function schemaSql() {
  return readFileSync(schemaPath(), 'utf8');
}
