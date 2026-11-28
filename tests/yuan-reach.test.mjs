import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import test from 'node:test';

const require = createRequire(import.meta.url);
const reach = require('../bus_visualization/dist/yuan-reach.js');

// 一条正南正北的假线路，每站约 0.01 度 ≈ 1112 米，便于手算里程。
function route({ key = 'r1', line = '测试1路', direction = '甲--乙', fareType = 'fixed_one', count = 5 } = {}) {
  return {
    key,
    lineName: line,
    direction,
    fareType,
    stops: Array.from({ length: count }, (_, index) => ({
      name: `${line}站${index + 1}`,
      latitude: 31.2 - index * 0.01,
      longitude: 121.5,
      sequence: index + 1
    }))
  };
}

function entry(overrides = {}) {
  const base = route(overrides.routeOptions || {});
  return Object.assign({}, base, {
    originIndex: overrides.originIndex ?? 0,
    farthestIndex: overrides.farthestIndex ?? null
  });
}

const ORIGIN = { name: '起点', coordinate: [31.2, 121.5] };

test('固定 1 元线路从本站一直到终点都算可达', () => {
  const result = reach.computeReach([entry({ originIndex: 1 })], { origin: ORIGIN });
  assert.equal(result.directions.length, 1);
  const direction = result.directions[0];
  assert.equal(direction.kind, 'whole');
  assert.equal(direction.toIndex, 4);
  assert.equal(direction.stopCount, 3);
  assert.equal(direction.fare, 1);
  assert.equal(direction.farthest.name, '测试1路站5');
  // 3 站 × 0.01 度纬度 ≈ 3336 米
  assert.ok(direction.meters > 3200 && direction.meters < 3450, `里程异常：${direction.meters}`);
});

test('0 元线路计为免费且仍落在 1 元以内', () => {
  const result = reach.computeReach([
    entry({ routeOptions: { key: 'f0', line: '免费线', fareType: 'fixed_zero' }, originIndex: 2 })
  ], { origin: ORIGIN });
  const direction = result.directions[0];
  assert.equal(direction.kind, 'free');
  assert.equal(direction.fare, 0);
  assert.equal(direction.stopCount, 2);
  assert.equal(result.totals.freeDirections, 1);
});

test('分段计价线路按标注的最远到站截断', () => {
  const result = reach.computeReach([
    entry({ routeOptions: { key: 'a1', line: '分段线', fareType: 'starts_at_one' }, originIndex: 0, farthestIndex: 2 })
  ], { origin: ORIGIN });
  const direction = result.directions[0];
  assert.equal(direction.kind, 'annotated');
  assert.equal(direction.toIndex, 2);
  assert.equal(direction.stopCount, 2);
  assert.equal(direction.farthest.name, '分段线站3');
});

test('标注区间不向前延伸的方向计入 unknown 而不是产生空方向', () => {
  const result = reach.computeReach([
    entry({ routeOptions: { key: 'a2', line: '分段线', fareType: 'starts_at_one' }, originIndex: 3, farthestIndex: 3 })
  ], { origin: ORIGIN });
  assert.equal(result.directions.length, 0);
  assert.equal(result.unknown, 1);
});

test('同一物理站点被多个方向经过时只统计一次并合并线路名', () => {
  const shared = { name: '换乘站', latitude: 31.19, longitude: 121.5, sequence: 2 };
  const first = route({ key: 's1', line: '甲线' });
  const second = route({ key: 's2', line: '乙线' });
  first.stops[1] = { ...shared };
  second.stops[1] = { ...shared };
  const result = reach.computeReach([
    Object.assign({}, first, { originIndex: 0, farthestIndex: null }),
    Object.assign({}, second, { originIndex: 0, farthestIndex: null })
  ], { origin: ORIGIN });
  const hit = result.stops.find(stop => stop.name === '换乘站');
  assert.ok(hit, '应包含换乘站');
  assert.deepEqual(hit.lines.sort(), ['乙线', '甲线'].sort());
  const duplicated = result.stops.filter(stop => stop.name === '换乘站');
  assert.equal(duplicated.length, 1);
});

test('本站自身不计入可达站点', () => {
  const result = reach.computeReach([entry({ originIndex: 0 })], { origin: ORIGIN });
  assert.ok(result.stops.every(stop => stop.name !== '测试1路站1'));
  assert.equal(result.totals.stops, result.directions[0].stopCount);
});

test('bounds 覆盖本站与全部可达站点，最长方向记入 totals', () => {
  const far = route({ key: 'long', line: '长线', count: 6 });
  far.stops[5] = { name: '长线终点', latitude: 30.9, longitude: 121.6, sequence: 6 };
  const result = reach.computeReach([
    entry({ originIndex: 0 }),
    Object.assign({}, far, { originIndex: 0, farthestIndex: null })
  ], { origin: ORIGIN });
  assert.ok(result.bounds);
  assert.ok(result.bounds[0][0] <= 30.9 && result.bounds[1][0] >= 31.2);
  assert.ok(result.bounds[0][1] <= 121.5 && result.bounds[1][1] >= 121.6);
  assert.equal(result.totals.farthest.lineName, '长线');
  assert.ok(result.totals.maxMeters > result.directions[1].meters);
});

test('空方向列表与缺站点的方向都安全处理', () => {
  const empty = reach.computeReach([], { origin: ORIGIN });
  assert.equal(empty.directions.length, 0);
  assert.equal(empty.totals.stops, 0);
  assert.ok(empty.bounds, '只有本站时也应给出 bounds');

  const broken = reach.computeReach([{ key: 'x', lineName: '坏线', stops: [] }], { origin: ORIGIN });
  assert.equal(broken.directions.length, 0);
  assert.equal(broken.unknown, 1);
});

test('里程格式化按量级切换米与公里', () => {
  assert.equal(reach.formatKilometers(320), '320 米');
  assert.equal(reach.formatKilometers(1250), '1.3 公里');
  assert.equal(reach.formatKilometers(12300), '12 公里');
});
