/* fare-editor.js（录入页）纯函数的单元测试。
 *
 * 录入页是数据质量的第一道关口（保存后直接触发重建与同步），这里重点覆盖
 * 文件名清洗、HTML 转义和 localStorage 读写容错——此前坏数据会让整页白屏。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateFunctions } from './extract-function.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(path.join(ROOT, 'bus_visualization', 'dist', 'fare-editor.js'), 'utf8');

function makeLocalStorage({ corrupted = false, throwing = false } = {}) {
  const store = new Map();
  if (corrupted) store.set('fare-v1:r1', '{oops');
  return {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem(key, value) {
      if (throwing) throw new Error('QuotaExceededError');
      store.set(key, String(value));
    },
    removeItem: key => store.delete(key)
  };
}

function build({ corrupted = false, throwing = false } = {}) {
  const toasts = [];
  const sandbox = evaluateFunctions(source, ['escapeHtml', 'routeKey', 'safeFilename',
    'loadAnswers', 'persistAnswers'], {
    localStorage: makeLocalStorage({ corrupted, throwing }),
    toast: message => toasts.push(message)
  });
  sandbox.state = { route: { amap_line_id: 'r1', source_line_name: '测试线' }, answers: {} };
  return { sandbox, toasts };
}

test('safeFilename 替换 Windows 非法字符（与后端 serve_bus_tool 口径一致）', () => {
  const { sandbox } = build();
  assert.equal(sandbox.safeFilename('1675路/乐兴线'), '1675路／乐兴线');
  assert.equal(sandbox.safeFilename('a<b>c:d"e|f?g*h'), 'a＜b＞c：d＂e｜f？g＊h');
  assert.equal(sandbox.safeFilename('1845路(15:00后)'), '1845路(15：00后)');
});

test('escapeHtml 转义含单引号在内的五类字符', () => {
  const { sandbox } = build();
  assert.equal(sandbox.escapeHtml(`<b>&"'`),
    '&lt;b&gt;&amp;&quot;&#39;');
});

test('routeKey 用录入格式前缀加高德线路 ID', () => {
  const { sandbox } = build();
  assert.equal(sandbox.routeKey({ amap_line_id: 'r1' }), 'fare-v1:r1');
});

test('loadAnswers 正常读取、缺失回落空对象、坏数据清掉重来', () => {
  const good = build();
  good.sandbox.state.answers = { 0: 2 };
  good.sandbox.localStorage.setItem('fare-v1:r1', JSON.stringify({ 0: 2 }));
  // loadAnswers 在 vm 沙箱里解析 JSON，对象原型来自沙箱 realm；展开成测试 realm 的对象再比较。
  assert.deepEqual({ ...good.sandbox.loadAnswers({ amap_line_id: 'r1' }) }, { 0: 2 });

  assert.deepEqual({ ...build().sandbox.loadAnswers({ amap_line_id: 'r1' }) }, {});

  const corrupted = build({ corrupted: true });
  assert.deepEqual({ ...corrupted.sandbox.loadAnswers({ amap_line_id: 'r1' }) }, {},
    'localStorage 被污染时应清空重开，而不是白屏');
});

test('persistAnswers 写入失败时给出提示而不是抛错', () => {
  const normal = build();
  normal.sandbox.state.answers = { 1: 3 };
  normal.sandbox.persistAnswers();
  assert.deepEqual(JSON.parse(normal.sandbox.localStorage.getItem('fare-v1:r1')), { 1: 3 });

  const throwing = build({ throwing: true });
  throwing.sandbox.state.answers = { 1: 3 };
  assert.doesNotThrow(() => throwing.sandbox.persistAnswers());
  assert.equal(throwing.toasts.length, 1, '写入失败应 toast 提醒');
});
