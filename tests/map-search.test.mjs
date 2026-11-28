import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const search = require('../bus_visualization/dist/transit-search.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 只覆盖测试用到的汉字，避免依赖外部拼音库。
const CHAR_INITIALS = {
  静: 'j', 安: 'a', 寺: 's', 南: 'n', 京: 'j', 西: 'x', 路: 'l', 成: 'c', 都: 'd', 北: 'b',
  人: 'r', 民: 'm', 上: 's', 嘉: 'j', 线: 'x', 招: 'z', 呼: 'h', 站: 'z', 中: 'z', 山: 's',
  公: 'g', 园: 'y', 临: 'l', 时: 's'
};

const LAT = 31.2234;
const LNG = 121.4455;
const METERS_PER_LAT = 111320;

function offset(northMeters, eastMeters = 0) {
  return {
    latitude: LAT + northMeters / METERS_PER_LAT,
    longitude: LNG + eastMeters / (METERS_PER_LAT * Math.cos(LAT * Math.PI / 180))
  };
}

function group(name, northMeters, options = {}) {
  return {
    key: options.key || `${name}@${northMeters}`,
    name,
    aliases: options.aliases || [name],
    ...offset(northMeters, options.eastMeters || 0),
    lineNames: options.lineNames || ['71路'],
    routeCount: options.routeCount ?? 2
  };
}

function buildIndex(stations, lines) {
  return search.buildIndex({
    lines: lines || [
      { name: '71路', directions: 2 },
      { name: '71路区间', directions: 1 },
      { name: '上嘉线', directions: 2 },
      { name: '71路B线', directions: 1 }
    ],
    stations,
    charInitials: CHAR_INITIALS
  });
}

test('拼音首字母：汉字取首字母、数字字母原样保留', () => {
  assert.equal(search.initialsOf('静安寺', CHAR_INITIALS), 'jas');
  assert.equal(search.initialsOf('71路', CHAR_INITIALS), '71l');
  assert.equal(search.initialsOf('上嘉线', CHAR_INITIALS), 'sjx');
  assert.equal(search.initialsOf('南京西路(成都北路)', CHAR_INITIALS), 'njxlcdbl');
});

test('0号需求：同名多坐标站点按大站合并，远处重名不合并', () => {
  const stations = search.buildStations([
    group('静安寺', 0, { routeCount: 8 }),
    group('静安寺', 120, { routeCount: 2, aliases: ['静安寺', '静安寺(下客站)'] }),
    group('静安寺', 2000, { routeCount: 1 }),
    group('临时站', 0, { routeCount: 1 }),
    group('临时站', 4000, { routeCount: 1 })
  ], { mergeMeters: 300 });

  const jingan = stations.filter(station => station.name === '静安寺');
  assert.equal(jingan.length, 2, '近邻两条应合并，2 公里外的同名站保持独立');
  const merged = jingan.find(station => station.positions === 2);
  assert.ok(merged, '应存在由两个位置合并成的大站');
  assert.equal(merged.routeCount, 10);
  assert.deepEqual(merged.aliases.sort(), ['静安寺', '静安寺(下客站)']);
  assert.equal(merged.keys.length, 2);

  const temporary = stations.filter(station => station.name === '临时站');
  assert.equal(temporary.length, 2, '相隔 4 公里的“临时站”不应被合并');
});

test('拼音首字母检索命中站点', () => {
  const index = buildIndex(search.buildStations([
    group('静安寺', 0, { routeCount: 12, lineNames: ['71路', '上嘉线'] }),
    group('南京西路成都北路', 400, { routeCount: 4, lineNames: ['71路'] })
  ]));
  const result = search.search(index, 'jas');
  assert.equal(result.intent, 'stop');
  assert.equal(result.stopHits[0].name, '静安寺');
  assert.equal(result.stopHits[0].reason, 'initials');
});

test('线路名支持数字前缀与模糊匹配', () => {
  const index = buildIndex(search.buildStations([group('静安寺', 0)]));
  assert.equal(search.search(index, '71').lineHits[0].name, '71路');
  assert.ok(search.search(index, '71').lineHits.some(hit => hit.name === '71路区间'));
  // 少一个字的模糊输入仍能命中
  assert.equal(search.search(index, '上嘉').lineHits[0].name, '上嘉线');
});

test('站点名模糊匹配与错别字容忍', () => {
  const index = buildIndex(search.buildStations([
    group('静安寺', 0),
    group('中山公园', 800)
  ]));
  assert.equal(search.search(index, '山园').stopHits[0].name, '中山公园', '跨字模糊应命中“中山公园”');
  assert.equal(search.search(index, '静安伺').stopHits[0].name, '静安寺', '一字之差应命中“静安寺”');
});

test('大站别名参与检索', () => {
  const stations = search.buildStations([
    group('南京西路成都北路', 0, { aliases: ['南京西路成都北路', '成都北路南京西路'] })
  ]);
  const index = buildIndex(stations);
  const result = search.search(index, '成都北路');
  assert.equal(result.stopHits.length, 1);
  assert.equal(result.stopHits[0].name, '南京西路成都北路');
});

test('线路 + 站点混合检索：分隔符写法', () => {
  const index = buildIndex(search.buildStations([
    group('静安寺', 0, { routeCount: 12, lineNames: ['71路', '上嘉线'] }),
    group('静安寺地铁站', 260, { routeCount: 3, lineNames: ['上嘉线'] }),
    group('中山公园', 3000, { routeCount: 6, lineNames: ['71路'] })
  ]));
  const result = search.search(index, '71路 静安寺');
  assert.equal(result.intent, 'mixed');
  assert.equal(result.lineHits[0].name, '71路');
  assert.ok(result.lineHits[0].matchedStops.includes('静安寺'));
  const jingan = result.stopHits.find(hit => hit.name === '静安寺');
  assert.ok(jingan, '应返回匹配站点');
  assert.deepEqual(jingan.servedBy, ['71路']);
});

test('线路 + 站点混合检索：无分隔符写法', () => {
  const index = buildIndex(search.buildStations([
    group('静安寺', 0, { routeCount: 12, lineNames: ['71路'] })
  ]));
  const result = search.search(index, '71路静安寺');
  assert.deepEqual(result.tokens, ['71路', '静安寺']);
  assert.equal(result.intent, 'mixed');
  assert.equal(result.lineHits[0].name, '71路');
});

test('站名里含“路”字不会被误判成线路', () => {
  const index = buildIndex(search.buildStations([
    group('人民路', 0, { routeCount: 5, lineNames: ['上嘉线'] })
  ]));
  const result = search.search(index, '人民路');
  assert.equal(result.intent, 'stop');
  assert.equal(result.stopHits[0].name, '人民路');
});

test('同时命中线路与站点时分开返回，并说明类型', () => {
  const index = buildIndex(search.buildStations([
    group('静安寺', 0, { routeCount: 9, lineNames: ['71路'] })
  ]), [
    { name: '静安寺', directions: 1 },
    { name: '静安寺环线', directions: 2 }
  ]);
  const result = search.search(index, '静安寺');
  assert.equal(result.intent, 'both');
  assert.ok(result.lineHits.length >= 1);
  assert.ok(result.stopHits.length >= 1);
});

test('空查询返回空结果', () => {
  const index = buildIndex(search.buildStations([group('静安寺', 0)]));
  assert.equal(search.search(index, '   ').intent, 'empty');
  assert.equal(search.search(index, '').lineHits.length, 0);
});

test('真实数据上按大站维度去重且拼音检索可用', () => {
  const routes = JSON.parse(require('node:fs').readFileSync(
    path.join(ROOT, 'bus_visualization/dist/data/eligible_routes.json'), 'utf8'));
  const initialPayload = JSON.parse(require('node:fs').readFileSync(
    path.join(ROOT, 'bus_visualization/dist/data/map/index.json'), 'utf8'));

  const byKey = new Map();
  routes.forEach(route => {
    route.stops.forEach(stop => {
      if (!Number.isFinite(stop.latitude) || !Number.isFinite(stop.longitude)) return;
      const key = `${stop.name}|${stop.longitude.toFixed(5)},${stop.latitude.toFixed(5)}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          key, name: stop.name, aliases: [stop.name],
          latitude: stop.latitude, longitude: stop.longitude, lineNames: []
        });
      }
      byKey.get(key).lineNames.push(route.source_line_name);
    });
  });
  const raw = [...byKey.values()].map(entry => ({
    ...entry,
    lineNames: [...new Set(entry.lineNames)],
    routeCount: entry.lineNames.length
  }));
  const stations = search.buildStations(raw, { mergeMeters: 300 });
  assert.ok(stations.length < raw.length, '归并后的大站数量应少于原始站点位置数');

  const lines = [...new Set(routes.map(route => route.source_line_name))]
    .map(name => ({ name, directions: routes.filter(route => route.source_line_name === name).length }));
  const index = search.buildIndex({ lines, stations, charInitials: initialPayload.initials });

  // 「松江客运中心」在原始数据里有 12 个坐标位置，合并成一条大站结果。
  const counts = new Map();
  stations.forEach(station => counts.set(station.name, (counts.get(station.name) || 0) + 1));
  assert.equal(counts.get('松江客运中心'), 1, '同一大站的多坐标位置应合并成一条结果');
  const merged = search.search(index, '松江客运中心').stopHits[0];
  assert.equal(merged.name, '松江客运中心');
  assert.ok(merged.positions >= 2, '结果应折叠多个站点位置');
  assert.ok(merged.keys.length === merged.positions, '每个位置都能定位到具体站点');

  // 拼音首字母：用真实站名的首字母反查，应命中同一个大站。
  const sample = stations.find(station => station.name === '松江客运中心');
  const initialsQuery = search.initialsOf(sample.name, initialPayload.initials);
  const pinyinHit = search.search(index, initialsQuery);
  assert.ok(pinyinHit.stopHits.some(hit => hit.name === '松江客运中心'), `首字母 ${initialsQuery} 应命中松江客运中心`);

  // 线路 + 站点混合：真实线路名 + 它经过的站名。
  const route = routes.find(item => /^\d+路$/.test(item.source_line_name) && item.stops.length > 6);
  const stopName = route.stops[3].name;
  const mixed = search.search(index, `${route.source_line_name} ${stopName}`);
  assert.equal(mixed.intent, 'mixed');
  assert.equal(mixed.lineHits[0].name, route.source_line_name);
  assert.ok(mixed.stopHits.some(hit => hit.name === stopName));

  // 数字线路号差一位不能被当作错别字命中。
  const near = search.search(index, '1002路').lineHits.map(hit => hit.name);
  assert.ok(!near.includes('1001路'), '1002路 不应因“错一个字”命中 1001路');
});
