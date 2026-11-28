/* 资源版本号与内容指纹的同步校验。
 *
 * dist 页面里本地 JS/CSS 的 ?v= 由 tools/bump_asset_versions.py 写成文件内容
 * 指纹（sha256 前 10 位）：文件一变指纹就变。改了 JS 但忘记跑 bump 脚本时，
 * 这个测试会直接失败并提示运行命令——比以前"记住手工改版本号"可靠得多。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'bus_visualization', 'dist');
const PAGES = ['index.html', 'fare-editor.html'];
const REF_RE = /(src|href)="(\.\/[A-Za-z0-9_./-]+\.(?:js|css))\?v=([^"]+)"/g;

const fingerprint = file =>
  crypto.createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 10);

test('页面里每个本地资源的 ?v= 都与文件内容指纹一致', () => {
  for (const page of PAGES) {
    const html = readFileSync(path.join(DIST, page), 'utf8');
    const refs = [...html.matchAll(REF_RE)];
    assert.ok(refs.length > 0, `${page} 应包含带 ?v= 的本地资源引用`);
    for (const [, , url, pin] of refs) {
      const asset = path.join(DIST, url.slice(2));
      assert.ok(readFileSync(asset), `${page} 引用的 ${url} 应存在`);
      const expected = fingerprint(asset);
      assert.equal(pin, expected,
        `${page} 里 ${url} 的 ?v=${pin} 已过期（应为 ${expected}），运行 python tools/bump_asset_versions.py`);
    }
  }
});

test('改动资源后指纹必须变化（防止指纹函数退化为常量）', () => {
  const a = fingerprint(path.join(DIST, 'app.js'));
  const b = fingerprint(path.join(DIST, 'map-plus.js'));
  assert.notEqual(a, b, '两个不同文件的指纹不应相同');
});
