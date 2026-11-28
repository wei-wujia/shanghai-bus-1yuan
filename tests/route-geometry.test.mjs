import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const geometry = require('../bus_visualization/dist/route-geometry.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'bus_visualization', 'dist', 'data');

const routes = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'processed', 'eligible_routes.json'), 'utf8'));
const overview = JSON.parse(fs.readFileSync(path.join(DATA, 'map', 'geometry-overview.json'), 'utf8')).geometry;

function routeKey(route) {
  return `${route.source_line_name}|${route.amap_line_id}`;
}

function findRoute(lineName, directionPart) {
  const route = routes.find(item =>
    item.source_line_name === lineName && (!directionPart || item.direction.startsWith(directionPart)));
  assert.ok(route, `未找到线路 ${lineName} ${directionPart || ''}`);
  return route;
}

function indexOf(route, keyword) {
  return route.stops.findIndex(stop => stop.name.includes(keyword));
}

function pathMeters(points) {
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    total += geometry.metersBetween(
      { latitude: points[index - 1][0], longitude: points[index - 1][1] },
      { latitude: points[index][0], longitude: points[index][1] }
    );
  }
  return total;
}

function straightMeters(points) {
  return geometry.metersBetween(
    { latitude: points[0][0], longitude: points[0][1] },
    { latitude: points[points.length - 1][0], longitude: points[points.length - 1][1] }
  );
}

function bearing(from, to) {
  const latitude = ((from[0] + to[0]) / 2) * Math.PI / 180;
  const dy = (to[0] - from[0]) * 111320;
  const dx = (to[1] - from[1]) * 111320 * Math.cos(latitude);
  return (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
}

function angleBetween(first, second) {
  const delta = Math.abs(first - second) % 360;
  return delta > 180 ? 360 - delta : delta;
}

// 用户报告的两条线路：概览几何下原实现会先朝反方向走一段再折回。
const CASES = [
  { line: '申川专线', direction: '川沙客运站', from: '海宁路浙江北路', to: '上海火车站' },
  { line: '沪嘉专线', direction: '南门公交站', from: '恒丰路天目西路', to: '成都北路南京西路' }
];

for (const item of CASES) {
  test(`明细几何：${item.line} ${item.from} → ${item.to} 不出现回折`, () => {
    const route = findRoute(item.line, item.direction);
    const fromIndex = indexOf(route, item.from);
    const toIndex = indexOf(route, item.to);
    assert.ok(fromIndex >= 0 && toIndex > fromIndex, '起终点索引异常');

    const points = geometry.parsePolyline(route.polyline);
    const segment = geometry.rangePoints(points, route.stops, fromIndex, toIndex);
    assert.ok(segment && segment.length > 10, '未取到区间走向');

    const main = bearing(segment[0], segment[segment.length - 1]);
    const firstLegAngle = angleBetween(bearing(segment[0], segment[1]), main);
    assert.ok(firstLegAngle < 95, `首段与主方向夹角 ${firstLegAngle.toFixed(1)}°，存在回折`);

    const ratio = pathMeters(segment) / straightMeters(segment);
    assert.ok(ratio < 1.35, `区间绕行比 ${ratio.toFixed(2)}，明显偏离实际走向`);
  });

  test(`概览几何：${item.line} 同一区间也不回折`, () => {
    const route = findRoute(item.line, item.direction);
    const fromIndex = indexOf(route, item.from);
    const toIndex = indexOf(route, item.to);
    const points = geometry.parsePolyline(overview[routeKey(route)]);
    assert.ok(points, '缺少概览几何');

    const segment = geometry.rangePoints(points, route.stops, fromIndex, toIndex);
    assert.ok(segment && segment.length >= 2, '未取到区间走向');

    // 抽稀后的折线允许有偏差，但不允许起步就朝反方向走。
    const main = bearing(segment[0], segment[segment.length - 1]);
    const firstLegAngle = angleBetween(bearing(segment[0], segment[1]), main);
    assert.ok(firstLegAngle < 100, `概览几何首段夹角 ${firstLegAngle.toFixed(1)}°`);
    const ratio = pathMeters(segment) / straightMeters(segment);
    assert.ok(ratio < 1.7, `概览几何绕行比 ${ratio.toFixed(2)}`);
  });
}

test('折线方向与站点顺序相反时自动翻转', () => {
  const route = findRoute('申川专线', '川沙客运站');
  const fromIndex = indexOf(route, '海宁路浙江北路');
  const toIndex = indexOf(route, '上海火车站');
  const points = geometry.parsePolyline(route.polyline);
  const reversed = points.slice().reverse();

  const forward = geometry.rangePoints(points, route.stops, fromIndex, toIndex);
  const backward = geometry.rangePoints(reversed, route.stops, fromIndex, toIndex);
  assert.ok(forward && backward, '两个方向都应匹配成功');
  assert.ok(Math.abs(pathMeters(forward) - pathMeters(backward)) < 5, '正反折线应得到同一段走向');
  assert.ok(Math.abs(forward[0][0] - backward[0][0]) < 1e-9 && Math.abs(forward[0][1] - backward[0][1]) < 1e-9);
});

test('终点在起点之前（反向区间）返回 null', () => {
  const route = findRoute('申川专线', '川沙客运站');
  const fromIndex = indexOf(route, '上海火车站');
  const toIndex = indexOf(route, '海宁路浙江北路');
  const points = geometry.parsePolyline(route.polyline);
  assert.equal(geometry.rangePoints(points, route.stops, fromIndex, toIndex), null);
});

test('无效输入统一返回 null', () => {
  const route = findRoute('申川专线', '川沙客运站');
  const points = geometry.parsePolyline(route.polyline);
  assert.equal(geometry.rangePoints(null, route.stops, 0, 1), null);
  assert.equal(geometry.rangePoints(points, null, 0, 1), null);
  assert.equal(geometry.rangePoints(points, route.stops, 3, 3), null);
  assert.equal(geometry.rangePoints(points, route.stops, -1, 3), null);
  assert.equal(geometry.rangePoints(points, route.stops, 0, route.stops.length), null);
  assert.equal(geometry.parsePolyline(''), null);
  assert.equal(geometry.parsePolyline('abc;def'), null);
});

test('站点坐标缺失时返回 null，由调用方回退', () => {
  const stops = [
    { name: 'A', latitude: 31.2, longitude: 121.4 },
    { name: 'B', latitude: null, longitude: null },
    { name: 'C', latitude: 31.21, longitude: 121.41 }
  ];
  const points = [[31.2, 121.4], [31.21, 121.41]];
  assert.equal(geometry.rangePoints(points, stops, 0, 1), null);
  assert.ok(geometry.rangePoints(points, stops, 0, 2));
});

test('相邻两站落在同一段折线上时仍能取到走向', () => {
  const points = [[31.2, 121.4], [31.21, 121.41], [31.22, 121.42]];
  const stops = [
    { name: 'A', latitude: 31.205, longitude: 121.405 },
    { name: 'B', latitude: 31.208, longitude: 121.408 }
  ];
  const segment = geometry.rangePoints(points, stops, 0, 1);
  assert.ok(segment && segment.length >= 2);
  assert.ok(pathMeters(segment) < 500, '同段内区间不应绕远');
});

test('visibleRanges：1 元起步线路只返回标注过的 1 元可乘区间', () => {
  const entry = {
    visible_runs: [
      { from_sequence: 1, to_sequence: 5 },
      { from_sequence: 8, to_sequence: 10 }
    ]
  };
  assert.deepEqual(geometry.visibleRanges('starts_at_one', entry, 12), [[0, 4], [7, 9]]);
});

test('visibleRanges：未标注方向与非 1 元线路仍整条显示', () => {
  assert.deepEqual(geometry.visibleRanges('starts_at_one', null, 6), [[0, 5]]);
  assert.deepEqual(geometry.visibleRanges('starts_at_one', { visible_runs: [] }, 6), []);
  assert.deepEqual(geometry.visibleRanges('fixed_one', { visible_runs: [{ from_sequence: 1, to_sequence: 2 }] }, 6), [[0, 5]]);
  assert.deepEqual(geometry.visibleRanges('fixed_zero', null, 6), [[0, 5]]);
});

test('visibleRanges：越界或倒置的区间被丢弃', () => {
  const entry = {
    visible_runs: [
      { from_sequence: 0, to_sequence: 3 },
      { from_sequence: 4, to_sequence: 4 },
      { from_sequence: 4, to_sequence: 99 },
      { from_sequence: 2, to_sequence: 3 }
    ]
  };
  assert.deepEqual(geometry.visibleRanges('starts_at_one', entry, 6), [[1, 2]]);
});

test('真实数据：上石线的非 1 元区间不会进入全览绘制区间', () => {
  const route = findRoute('上石线', '石化汽车站--上海南站');
  const intervals = JSON.parse(fs.readFileSync(path.join(DATA, 'fare_intervals.json'), 'utf8'));
  const entry = intervals.directions.find(item =>
    item.route_key === `${route.source_line_name}|${route.amap_line_id}`);
  assert.ok(entry, '上石线应有 1 元区间标注');

  const ranges = geometry.visibleRanges('starts_at_one', entry, route.stops.length);
  assert.ok(ranges.length > 1, '存在多段不连续的 1 元可乘区间');
  assert.notDeepEqual(ranges, [[0, route.stops.length - 1]], '不能整条线路都画');

  const visibleStops = ranges.reduce((sum, [from, to]) => sum + to - from + 1, 0);
  assert.ok(visibleStops < route.stops.length, '非 1 元可乘的站点应被排除');
  assert.equal(visibleStops, entry.visible_stop_sequences.length);

  const points = geometry.parsePolyline(overview[`${route.source_line_name}|${route.amap_line_id}`]);
  assert.ok(points && points.length > 1);
  const drawn = ranges.reduce((sum, [from, to]) => {
    const segment = geometry.rangePoints(points, route.stops, from, to);
    return sum + (segment ? pathMeters(segment) : 0);
  }, 0);
  const whole = pathMeters(points);
  assert.ok(drawn > 0 && drawn < whole, `可见走向应短于整条线路：${Math.round(drawn)} < ${Math.round(whole)}`);
});

test('全览聚合渲染使用同一可见区间口径，不再整条推送线路', () => {
  const source = fs.readFileSync(path.join(ROOT, 'bus_visualization/dist/map-plus.js'), 'utf8');
  assert.match(source, /routeGeoLib\.visibleRanges\(/, '全览渲染应复用几何库的可见区间函数');
  assert.match(source, /networkRanges\(route\)\.forEach/, '全览渲染应按区间逐段画线');
  assert.doesNotMatch(source, /groups\.get\(key\)\.lines\.push\(points\);/, '不能把整条线路直接推入绘制分组');
});
