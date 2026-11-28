import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const codec = require('../bus_visualization/dist/map-data-codec.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'bus_visualization/dist');

const readJson = file => JSON.parse(readFileSync(file, 'utf8'));

test('紧凑索引能还原成与原始线路数据一致的字段结构', () => {
  const original = readJson(path.join(DIST, 'data/eligible_routes.json'));
  const payload = readJson(path.join(DIST, 'data/map/index.json'));
  const decoded = codec.decodeIndex(payload);
  const routes = decoded.routes;

  assert.equal(routes.length, original.length, '线路条数应一致');
  assert.ok(decoded.lines.length > 500);

  const originalByKey = new Map(original.map(route => [codec.routeKey(route), route]));
  let stopCount = 0;
  routes.forEach(route => {
    const source = originalByKey.get(codec.routeKey(route));
    assert.ok(source, `缺少原始线路 ${codec.routeKey(route)}`);
    assert.equal(route.source_line_name, source.source_line_name);
    assert.equal(route.direction, source.direction);
    assert.equal(route.fare_type, source.fare_type);
    assert.equal(route.basic_price, source.basic_price);
    assert.equal(route.total_price, source.total_price);
    assert.equal(route.stops.length, source.stops.length);
    assert.equal(route.polyline, '', '走向默认留空，由几何文件按需补上');
    route.stops.forEach((stop, index) => {
      const expected = source.stops[index];
      assert.equal(stop.name, expected.name);
      assert.equal(stop.sequence, expected.sequence);
      assert.equal(stop.amap_stop_id, expected.amap_stop_id || '');
      assert.ok(Math.abs(stop.longitude - expected.longitude) < 1e-6, '经度误差应小于 1e-6');
      assert.ok(Math.abs(stop.latitude - expected.latitude) < 1e-6, '纬度误差应小于 1e-6');
      stopCount += 1;
    });
  });
  assert.ok(stopCount > 20000, `站点位置应完整还原，实际 ${stopCount}`);
});

test('索引首屏体积明显小于原始数据', () => {
  const originalBytes = statSync(path.join(DIST, 'data/eligible_routes.json')).size;
  const indexBytes = statSync(path.join(DIST, 'data/map/index.json')).size;
  const overviewBytes = statSync(path.join(DIST, 'data/map/geometry-overview.json')).size;
  assert.ok(indexBytes < originalBytes * 0.2, '索引应小于原始数据的 20%');
  assert.ok(indexBytes + overviewBytes < originalBytes * 0.3, '首屏数据（索引 + 概览走向）应小于原始数据的 30%');
});

test('概览走向覆盖所有带走向的线路且可被解析', () => {
  const payload = readJson(path.join(DIST, 'data/map/index.json'));
  const geometry = codec.decodeOverviewGeometry(readJson(path.join(DIST, 'data/map/geometry-overview.json')));
  const original = readJson(path.join(DIST, 'data/eligible_routes.json'));
  const withPolyline = original.filter(route => typeof route.polyline === 'string' && route.polyline.trim().length > 8);
  assert.ok(withPolyline.length > 900);

  const missing = withPolyline.filter(route => !geometry[codec.routeKey(route)]);
  assert.equal(missing.length, 0, '每条线路都应有概览走向');

  const keys = Object.keys(geometry);
  assert.ok(keys.length >= withPolyline.length);
  keys.slice(0, 50).forEach(key => {
    const points = geometry[key].split(';');
    assert.ok(points.length >= 2, `${key} 走向点数过少`);
    const [longitude, latitude] = points[0].split(',').map(Number);
    assert.ok(Number.isFinite(longitude) && Number.isFinite(latitude));
  });
  assert.ok(payload.source.overview_points < payload.source.polyline_points, '概览走向应做过抽稀');
});

test('按线路明细文件可按需读取，且与概览走向一一对应', () => {
  const manifest = readJson(path.join(DIST, 'data/map/lines/manifest.json'));
  const names = Object.keys(manifest.lines);
  assert.ok(names.length > 500);
  assert.equal(new Set(names.map(name => manifest.lines[name].slug)).size, names.length, 'slug 不应重复');

  const sampleNames = names.slice(0, 5);
  sampleNames.forEach(name => {
    const payload = codec.decodeLineGeometry(readJson(
      path.join(DIST, 'data/map/lines', `${manifest.lines[name].slug}.json`)));
    assert.equal(payload.line, name);
    const keys = Object.keys(payload.geometry);
    assert.ok(keys.length > 0);
    keys.forEach(key => {
      assert.equal(key.split('|')[0], name);
      assert.ok(payload.geometry[key].includes(','), '明细走向应为 lng,lat 字符串');
    });
  });
});

test('票价区间数据里的路由键都能在索引中找到', () => {
  const payload = readJson(path.join(DIST, 'data/map/index.json'));
  const keys = new Set(codec.decodeIndex(payload).routes.map(codec.routeKey));
  const fares = readJson(path.join(DIST, 'data/fare_intervals.json'));
  const missing = (fares.directions || []).filter(entry => !keys.has(entry.route_key));
  assert.equal(missing.length, 0, `有 ${missing.length} 条区间数据找不到对应线路`);
});
