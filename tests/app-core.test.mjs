/* app.js 纯函数的单元测试。
 *
 * app.js 是无构建的浏览器脚本、顶层直接操作 DOM，不能整文件加载；
 * 这里用 extract-function 把纯逻辑切出来放进 vm 沙箱求值，只覆盖
 * 展示层与输入处理的核心函数（转义、配色、票价文案、半径输入、站点键）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateFunctions } from './extract-function.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const READ = file => readFileSync(path.join(ROOT, ...file.split('/')), 'utf8');
const source = READ('bus_visualization/dist/app.js');
const palette = source.match(/const palette = \[[^\]]*\];/)?.[0]
  ?? assert.fail('app.js 应定义调色板');

const sandbox = evaluateFunctions(source, ['escapeHtml', 'colorFor', 'colorForRoute',
  'priceLabel', 'dataAsOfLabel', 'normalizeNearbyRadius', 'formatRadiusKm', 'stopKey'], {
  palette: JSON.parse(palette.replace('const palette =', '').replace(/;$/, '').replace(/'/g, '"')),
  state: { nearbyRadiusKm: 1 }
});

test('escapeHtml 转义五类字符，空值输出空串', () => {
  assert.equal(sandbox.escapeHtml('<script>&"\'</script>'),
    '&lt;script&gt;&amp;&quot;&#39;&lt;/script&gt;');
  assert.equal(sandbox.escapeHtml(null), '');
  assert.equal(sandbox.escapeHtml(undefined), '');
});

test('colorForRoute 按票价类型固定取色，其余按线路名散列', () => {
  assert.equal(sandbox.colorForRoute({ fare_type: 'starts_at_one' }), '#c33f73');
  assert.equal(sandbox.colorForRoute({ fare_type: 'fixed_zero' }), '#d17a00');
  const fixedOne = sandbox.colorForRoute({ fare_type: 'fixed_one', source_line_name: '01路' });
  assert.ok(sandbox.palette.includes(fixedOne), `fixed_one 应取调色板色，实际 ${fixedOne}`);
  // 同名线路散列取色必须稳定，否则同一批次刷新时线色会跳变。
  assert.equal(sandbox.colorFor('71路中运量'), sandbox.colorFor('71路中运量'));
  assert.ok(sandbox.palette.includes(sandbox.colorFor('71路中运量')));
});

test('priceLabel 区分 1 元起步与固定票价', () => {
  assert.equal(sandbox.priceLabel({ fare_type: 'starts_at_one', total_price: '5' }),
    '1 元起步 · 最高 5 元');
  assert.equal(sandbox.priceLabel({ fare_type: 'starts_at_one', total_price: '' }),
    '1 元起步 · 最高 未知 元');
  assert.equal(sandbox.priceLabel({ fare_type: 'fixed_one', total_price: '1' }), '1 元');
});

test('dataAsOfLabel 把索引生成时间转成“数据截至”文案，异常输入返回空串', () => {
  assert.equal(sandbox.dataAsOfLabel('2026-11-28T09:30:00+0800'), '数据截至 2026年11月28日');
  assert.equal(sandbox.dataAsOfLabel('2026-01-05T00:00:00+0800'), '数据截至 2026年1月5日');
  assert.equal(sandbox.dataAsOfLabel('not-a-date'), '');
  assert.equal(sandbox.dataAsOfLabel(undefined), '');
});

test('normalizeNearbyRadius 限幅 0.1–50km 并保留一位小数，非法输入回落默认值', () => {
  assert.equal(sandbox.normalizeNearbyRadius('1.23'), 1.2);
  assert.equal(sandbox.normalizeNearbyRadius('0.05'), 0.1);
  assert.equal(sandbox.normalizeNearbyRadius('80'), 50);
  assert.equal(sandbox.normalizeNearbyRadius('abc'), 1);
  assert.equal(sandbox.normalizeNearbyRadius(undefined), 1);
  // 契约：Number(null) 是 0，按有限值处理并触底限幅，而不是回落默认值。
  assert.equal(sandbox.normalizeNearbyRadius(null), 0.1);
});

test('formatRadiusKm 整数不带小数点', () => {
  assert.equal(sandbox.formatRadiusKm(1), '1');
  assert.equal(sandbox.formatRadiusKm(1.5), '1.5');
});

test('stopKey 用站名加五位小数坐标，坐标精度变化不影响同一物理站', () => {
  const stop = { name: '人民广场', longitude: 121.47234567, latitude: 31.23123456 };
  assert.equal(sandbox.stopKey(stop), '人民广场|121.47235,31.23123');
});
