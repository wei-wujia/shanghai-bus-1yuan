import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const view = require('../bus_visualization/dist/view-state.js');

test('解析 ?line= / ?stop= / ?view= 组合', () => {
  const parsed = view.parse('?line=上嘉线&dir=嘉定客运中心--上海南站(南广场)&stop=南京西路@31.22340,121.44550&view=31.2234,121.4455,14&mode=line&data=20261125');
  assert.equal(parsed.line, '上嘉线');
  assert.equal(parsed.direction, '嘉定客运中心--上海南站(南广场)');
  assert.equal(parsed.stop.name, '南京西路');
  assert.deepEqual(parsed.stop.coordinate, [31.2234, 121.4455]);
  assert.deepEqual(parsed.view, { center: [31.2234, 121.4455], zoom: 14 });
  assert.equal(parsed.mode, 'line');
  assert.equal(parsed.dataVersion, '20261125');
  assert.equal(parsed.empty, false);
});

test('站点名可以不带坐标，视图越界时忽略', () => {
  const parsed = view.parse('?stop=静安寺&view=200,121,14');
  assert.equal(parsed.stop.name, '静安寺');
  assert.equal(parsed.stop.coordinate, null);
  assert.equal(parsed.view, null);
});

test('生成查询串时保留未知参数（data=）', () => {
  const query = view.format({
    line: '71路',
    stop: { name: '静安寺', coordinate: [31.2234, 121.4455] },
    view: { center: [31.2234, 121.4455], zoom: 12.4 },
    mode: 'stop'
  }, '?data=9&foo=bar');
  assert.ok(query.startsWith('?'));
  const params = new URLSearchParams(query.slice(1));
  assert.equal(params.get('line'), '71路');
  assert.equal(params.get('stop'), '静安寺@31.22340,121.44550');
  assert.equal(params.get('view'), '31.22340,121.44550,12.4');
  assert.equal(params.get('mode'), 'stop');
  assert.equal(params.get('data'), '9');
  assert.equal(params.get('foo'), 'bar');
});

test('格式与解析可往返', () => {
  const state = {
    line: '上嘉线',
    direction: '嘉定客运中心--上海南站(南广场)',
    stop: { name: '上海南站(南广场)', coordinate: [31.15508, 121.4321] },
    view: { center: [31.2, 121.4], zoom: 11 },
    mode: 'line'
  };
  const roundTrip = view.parse(view.format(state));
  assert.equal(roundTrip.line, state.line);
  assert.equal(roundTrip.direction, state.direction);
  assert.equal(roundTrip.stop.name, state.stop.name);
  assert.deepEqual(roundTrip.stop.coordinate, state.stop.coordinate);
  assert.deepEqual(roundTrip.view, state.view);
  assert.equal(roundTrip.mode, state.mode);
});

test('清空状态后不留下空参数', () => {
  assert.equal(view.format({ line: '', stop: null, view: null }, '?data=9'), '?data=9');
  assert.equal(view.format({}, ''), '');
});

test('状态签名用于判断是否需要写历史', () => {
  const first = { line: '71路', stop: { name: '静安寺', coordinate: [31.2, 121.4] }, view: { center: [31.2, 121.4], zoom: 12 } };
  const second = { line: '71路', stop: '静安寺@31.20000,121.40000', view: '31.20000,121.40000,12' };
  assert.equal(view.same(first, second), true);
  assert.equal(view.same(first, { ...first, line: '71路区间' }), false);
});

test('视野比较容忍极小的抖动', () => {
  const base = { center: [31.2234, 121.4455], zoom: 14 };
  assert.equal(view.sameView(base, { center: [31.223400001, 121.445500001], zoom: 14.001 }), true);
  assert.equal(view.sameView(base, { center: [31.2236, 121.4455], zoom: 14 }), false);
  assert.equal(view.sameView(base, { center: [31.2234, 121.4455], zoom: 15 }), false);
  assert.equal(view.sameView(base, null), false);
});

test('非法 view 参数被忽略而不是抛错', () => {
  assert.equal(view.parseView('abc'), null);
  assert.equal(view.parseView('31.2,121.4'), null);
  assert.equal(view.parseView('31.2,121.4,99'), null);
  assert.equal(view.parseView(''), null);
  assert.deepEqual(view.parseView('30.9,121.1,9'), { center: [30.9, 121.1], zoom: 9 });
});
