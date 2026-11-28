import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const planner = require('../bus_visualization/dist/transit-planner.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const LATITUDE = 31;
const METERS_PER_LAT_DEGREE = 111320;
const METERS_PER_LNG_DEGREE = 111320 * Math.cos(LATITUDE * Math.PI / 180);

// 站点按“相对原点的东向/北向偏移（米）”给出，便于精确控制换乘步行距离。
function spot(name, east, north) {
  return {
    name,
    longitude: 121 + east / METERS_PER_LNG_DEGREE,
    latitude: LATITUDE + north / METERS_PER_LAT_DEGREE
  };
}

function makeRoute(name, id, stops, fareType, prices = {}) {
  return {
    source_line_name: name,
    amap_line_id: id,
    direction: `${stops[0].name}--${stops.at(-1).name}`,
    fare_type: fareType,
    basic_price: prices.basic ?? '1',
    total_price: prices.total ?? '1',
    stops: stops.map((stop, index) => ({ ...stop, sequence: index + 1 }))
  };
}

function build(routes, entries = new Map()) {
  return planner.buildIndex(routes, entries, stop => stop.name);
}

function transfersOf(itinerary) {
  return itinerary.walks.filter(walk => walk.kind === 'transfer');
}

function lineStops(prefix, count, spacing, north = 0) {
  return Array.from({ length: count }, (_, index) => spot(`${prefix}${index}`, index * spacing, north));
}

test('a single fixed-one ride costs one yuan', () => {
  const index = build([makeRoute('测试1路', 'r1',
    [spot('A', 0, 0), spot('B', 900, 0), spot('C', 1800, 0)], 'fixed_one')]);
  const results = planner.findItineraries(index, 'A', 'C');
  assert.equal(results.length, 1);
  assert.equal(results[0].legs.length, 1);
  assert.equal(results[0].transfers, 0);
  assert.equal(results[0].totalFare, 1);
  assert.equal(results[0].legs[0].fare, 1);
  assert.equal(results[0].legs[0].toStopName, 'C');
});

// 上海换乘优惠：每段都在 1 元区间内时，两次换乘只花 1 元。
test('two legs with a same-station transfer still cost one yuan', () => {
  const index = build([
    makeRoute('测试1路', 'r1', [spot('A', 0, 0), spot('B', 900, 0), spot('C', 1800, 0)], 'fixed_one'),
    makeRoute('测试2路', 'r2', [spot('C', 1800, 0), spot('D', 2700, 0), spot('E', 3600, 0)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, 'A', 'E');
  assert.ok(results.length >= 1);
  const best = results[0];
  assert.equal(best.legs.length, 2);
  assert.equal(best.transfers, 1);
  assert.equal(best.totalFare, 1, `两段 1 元减一次换乘应为 1 元，实际 ${best.totalFare}`);
  assert.deepEqual(best.legs.map(leg => leg.fare), [1, 1]);
  const walks = transfersOf(best);
  assert.equal(walks.length, 1);
  assert.equal(walks[0].meters, 0);
  assert.equal(walks[0].sameStation, true);
});

// 换乘次数不再设上限：段数越多总价仍是 1 元。
test('unlimited transfers keep the whole trip at one yuan', () => {
  const chain = [];
  for (let step = 0; step <= 5; step += 1) chain.push(spot(`P${step}`, step * 700, 0));
  const routes = [];
  for (let step = 0; step < 5; step += 1) {
    routes.push(makeRoute(`接驳${step}`, `c${step}`, [chain[step], chain[step + 1]], 'fixed_one'));
  }
  // 给每一站再加一条平行线，保证每站都能换乘。
  for (let step = 0; step < 5; step += 1) {
    routes.push(makeRoute(`平行${step}`, `p${step}`, [chain[step], chain[step + 1]], 'fixed_one'));
  }
  const index = build(routes);
  const capped = planner.findItineraries(index, 'P0', 'P5', { maxTransfers: 2 });
  assert.ok(capped.every(item => item.transfers <= 2));
  const open = planner.findItineraries(index, 'P0', 'P5');
  assert.ok(open.length >= 1);
  const fiveLegs = open.find(item => item.legs.length === 5);
  assert.ok(fiveLegs, '不限换乘时应能找到 5 段方案');
  assert.equal(fiveLegs.transfers, 4);
  assert.equal(fiveLegs.totalFare, 1);
  // 内部封顶 6 段，搜索规模始终可控。
  assert.ok(open.every(item => item.legs.length <= planner.UNLIMITED_TRANSFER_CAP + 1));
});

test('a free leg makes the whole trip free', () => {
  const index = build([
    makeRoute('免费线', 'r1', [spot('A', 0, 0), spot('B', 500, 0)], 'fixed_zero', { basic: '0', total: '0' }),
    makeRoute('测试2路', 'r2', [spot('B', 500, 0), spot('C', 1500, 0)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, 'A', 'C');
  assert.ok(results.length >= 1);
  const mixed = results.find(item => item.legs.length === 2);
  assert.ok(mixed, '应能找到免费段加 1 元段的联程');
  assert.deepEqual(mixed.legs.map(leg => leg.fare), [0, 1]);
  assert.equal(mixed.totalFare, 0);
});

test('returns nothing for the same origin and destination', () => {
  const index = build([makeRoute('测试1路', 'r1', [spot('A', 0, 0), spot('B', 400, 0)], 'fixed_one')]);
  assert.deepEqual(planner.findItineraries(index, 'A', 'A'), []);
});

// 已标注 1 元区间：超出区间的那一段不能作为乘车段使用。
test('an annotated boundary blocks rides past the one yuan range', () => {
  const stops = lineStops('S', 6, 600);
  const route = makeRoute('分段线', 'rf', stops, 'starts_at_one', { basic: '1', total: '3' });
  // 每个上车站最多坐到第 4 站（序号 4，即下标 3）。
  const entries = new Map([['分段线|rf', { stops: stops.map(() => ({ farthest_sequence: 4 })) }]]);
  const index = build([route], entries);
  const within = planner.findItineraries(index, 'S0', 'S3');
  assert.equal(within.length, 1);
  assert.equal(within[0].legs.length, 1);
  assert.equal(within[0].totalFare, 1);
  // 第 1 站到第 6 站超出 1 元区间，本方向内无法成行。
  assert.deepEqual(planner.findItineraries(index, 'S0', 'S5'), []);
  // 但从下标 2 上车时区间同样只到第 4 站，可用作中间段。
  assert.equal(planner.findItineraries(index, 'S2', 'S3').length, 1);
  assert.deepEqual(planner.findItineraries(index, 'S2', 'S4'), []);
});

// 分段线路只能坐到标注的 1 元边界，之后的路程必须换到别的线继续。
test('a ride stops at the annotated boundary and the chain continues on another line', () => {
  const stops = lineStops('M', 6, 600);
  const route = makeRoute('分段线', 'rf', stops, 'starts_at_one', { basic: '1', total: '3' });
  const entries = new Map([['分段线|rf', {
    // 第 1 站起 1 元最多坐到第 3 站，后面的 4 站要另换线路。
    stops: stops.map((_, index) => ({ farthest_sequence: index === 0 ? 3 : 0 }))
  }]]);
  const feeder = makeRoute('摆渡线', 'rb', [spot('K', -900, 120), stops[0]], 'fixed_one');
  const onward = makeRoute('接驳线', 'rc', [stops[2], spot('N', 2100, 300), stops[5]], 'fixed_one');
  const index = build([feeder, route, onward], entries);
  const results = planner.findItineraries(index, 'K', 'M5', { walkMeters: 300 });
  assert.ok(results.length >= 1);
  const best = results[0];
  assert.deepEqual(best.legs.map(leg => leg.lineName), ['摆渡线', '分段线', '接驳线']);
  const middle = best.legs[1];
  assert.equal(middle.toSequence, 3, '分段线一段必须在标注的 1 元边界处下车');
  assert.equal(best.legs[2].fromStopName, 'M2', '接驳线从分段线 1 元边界处的下一站重新上车');
  assert.equal(best.totalFare, 1);
  // 去掉标注后该方向不再参与查询，最后一程也就断了。
  const bareIndex = build([feeder, route, onward]);
  assert.deepEqual(bareIndex.excluded, ['分段线|rf']);
  assert.deepEqual(planner.findItineraries(bareIndex, 'K', 'M5', { walkMeters: 300 }), []);
});

test('unannotated starts-at-one directions are excluded from the index', () => {
  const stops = lineStops('T', 7, 900);
  const route = makeRoute('未标注分段线', 'rg', stops, 'starts_at_one', { basic: '1', total: '4' });
  const index = build([route]);
  assert.deepEqual(index.excluded, ['未标注分段线|rg']);
  assert.equal(index.routes.has('未标注分段线|rg'), false);
  assert.deepEqual(planner.findItineraries(index, 'T0', 'T6'), []);
});

test('partial annotations only open the boarding stops that carry one', () => {
  const stops = lineStops('U', 5, 700);
  const route = makeRoute('部分标注线', 'rh', stops, 'starts_at_one', { basic: '1', total: '3' });
  const entries = new Map([['部分标注线|rh', {
    stops: stops.map((_, index) => ({ farthest_sequence: index === 1 ? 5 : 0 }))
  }]]);
  const index = build([route], entries);
  // 只有第 2 站（下标 1）能上 1 元段。
  assert.equal(planner.findItineraries(index, 'U1', 'U4').length, 1);
  assert.deepEqual(planner.findItineraries(index, 'U0', 'U4'), []);
});

// 换乘站可以是两个不同站点，直线距离在可调阈值内即可。
test('allows cross-station transfer within the walk limit and honours the limit', () => {
  const routes = [
    makeRoute('测试1路', 'r1', [spot('A', 0, 0), spot('B', 500, 0), spot('C', 1000, 0)], 'fixed_one'),
    makeRoute('测试2路', 'r2', [spot('C2', 1000, 445), spot('Z', 2000, 445)], 'fixed_one')
  ];
  const index = build(routes);

  const wide = planner.findItineraries(index, 'A', 'Z', { walkMeters: 500 });
  assert.ok(wide.length >= 1);
  assert.equal(wide[0].legs.length, 2);
  const walk = transfersOf(wide[0])[0];
  assert.ok(walk.meters > 400 && walk.meters <= 500, `换乘步行应约 445 米，实际 ${walk.meters}`);
  assert.equal(walk.sameStation, false);
  assert.equal(wide[0].totalFare, 1);
  assert.ok(wide.every(itinerary => transfersOf(itinerary).every(item => item.meters <= 500)));

  // 收紧步行上限后，同一对站点不再可换乘。
  assert.deepEqual(planner.findItineraries(index, 'A', 'Z', { walkMeters: 400 }), []);
  assert.deepEqual(planner.findItineraries(index, 'A', 'Z', { walkMeters: 0 }), []);
});

// 同一个换乘目标，C 站比 D 站更短更少站时优先展示 C 方案。
test('prefers the transfer stop that is shorter and has fewer stops', () => {
  const index = build([
    makeRoute('一线', 'r1', [
      spot('A', 0, 0), spot('B', 1000, 0), spot('C', 2000, 0), spot('D', 3000, 0), spot('E', 4000, 0)
    ], 'fixed_one'),
    makeRoute('近便支线', 'r2', [spot('U1', 1000, 150), spot('V', 1500, 1200), spot('Z', 2000, 2000)], 'fixed_one'),
    makeRoute('绕行线路', 'r3', [
      spot('W1', 3000, 150), spot('W2', 3600, 900), spot('W3', 3300, 1700), spot('Z', 2000, 2000)
    ], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, 'A', 'Z', { maxTransfers: 1 });
  assert.ok(results.length >= 1);
  const [first, ...rest] = results;
  assert.equal(first.legs[1].lineName, '近便支线', '应在 B 站换乘较近便的支线');
  assert.equal(first.shortest, true);
  assert.equal(first.fewestStops, true);
  assert.equal(first.totalFare, 1);
  // 绕行方案在里程、站数、换乘次数上全面更差，没有任何取舍价值，不再展示。
  assert.ok(!results.some(item => item.legs[1] && item.legs[1].lineName === '绕行线路'));
  assert.ok(rest.every(item => item.legs.length <= 2));
});

test('pins the distance champion first and the fewest-stops champion second', () => {
  const index = build([
    // 慢车一站一停（4 站），快车在同一个物理站换乘（0 米步行）后 1 站到终点，
    // 但快车绕了一小段，里程略长：两个口径的冠军不是同一个方案。
    makeRoute('市区慢线', 'r1', [
      spot('A', 0, 0), spot('l1', 500, 0), spot('l2', 1000, 0), spot('l3', 1500, 0), spot('Z', 2000, 0)
    ], 'fixed_one'),
    makeRoute('郊区快线', 'r2', [spot('l2', 1000, 0), spot('Z', 2400, 0)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, 'A', 'Z', { maxTransfers: 1, walkMeters: 500 });
  assert.ok(results.length >= 2);
  const minStops = Math.min(...results.map(item => item.stopCount));
  const minMeters = Math.min(...results.map(item => item.effectiveMeters));
  assert.equal(results[0].effectiveMeters, minMeters);
  assert.equal(results[0].shortest, true);
  assert.equal(results[0].fewestStops, false);
  assert.equal(results[1].stopCount, minStops);
  assert.equal(results[1].fewestStops, true);
  assert.equal(results.filter(item => item.shortest).length, 1);
  // 两个口径的冠军票价都仍是全程 1 元。
  assert.ok(results.every(item => item.totalFare === 1));
  // 切换到“站数最少”口径时，站数冠军排第一。
  const byStops = planner.findItineraries(index, 'A', 'Z', { maxTransfers: 1, walkMeters: 500, rankBy: 'stops' });
  assert.equal(byStops[0].stopCount, minStops);
  assert.equal(byStops[1].effectiveMeters, minMeters);
});

test('respects the maximum transfers option', () => {
  const index = build([
    makeRoute('一段', 'r1', [spot('A', 0, 0), spot('B', 600, 0)], 'fixed_one'),
    makeRoute('二段', 'r2', [spot('B', 600, 0), spot('C', 1200, 0)], 'fixed_one'),
    makeRoute('三段', 'r3', [spot('C', 1200, 0), spot('D', 1800, 0)], 'fixed_one')
  ]);
  assert.equal(planner.findItineraries(index, 'A', 'B', { maxTransfers: 0 })[0].legs.length, 1);
  assert.deepEqual(planner.findItineraries(index, 'A', 'C', { maxTransfers: 0 }), []);
  assert.equal(planner.findItineraries(index, 'A', 'C', { maxTransfers: 1 })[0].legs.length, 2);
  assert.deepEqual(planner.findItineraries(index, 'A', 'D', { maxTransfers: 1 }), []);
  const results = planner.findItineraries(index, 'A', 'D', { maxTransfers: 2 });
  assert.ok(results.some(item => item.legs.length === 3));
  assert.ok(results.every(item => item.legs.length <= 3));
});

test('walks from the origin when the nearest board is on a neighbouring stop', () => {
  const index = build([
    makeRoute('测试1路', 'r1', [spot('A', 0, 0), spot('A1', 600, 0)], 'fixed_one'),
    makeRoute('测试2路', 'r2', [spot('A0', 200, 0), spot('C', 1200, 0)], 'fixed_one')
  ]);
  const direct = planner.findItineraries(index, 'A', 'C', { walkMeters: 0 });
  assert.deepEqual(direct, [], '不允许步行时无法上车');
  const results = planner.findItineraries(index, 'A', 'C', { walkMeters: 300 });
  assert.equal(results.length, 1);
  const originWalk = results[0].walks.find(walk => walk.kind === 'origin');
  assert.ok(originWalk, '起点应记录一段步行');
  assert.ok(originWalk.meters > 100 && originWalk.meters <= 300);
  assert.equal(originWalk.fromName, null);
  assert.equal(originWalk.toName, 'A0');
  assert.equal(results[0].legs[0].fromStopName, 'A0');
});

test('records a destination walk to a nearby stop', () => {
  const index = build([
    makeRoute('测试1路', 'r1', [spot('A', 0, 0), spot('B', 800, 0), spot('C', 1600, 0)], 'fixed_one'),
    makeRoute('测试2路', 'r2', [spot('Z', 1100, 0), spot('Z1', 2400, 0)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, 'A', 'Z', { walkMeters: 500 });
  assert.ok(results.length >= 1);
  const endWalk = results[0].walks.find(walk => walk.kind === 'destination');
  assert.ok(endWalk);
  assert.ok(endWalk.meters > 200 && endWalk.meters <= 500);
  assert.equal(endWalk.toName, null);
  assert.equal(endWalk.fromName, 'B');
});

test('builds an index from the real route data', () => {
  const routes = JSON.parse(readFileSync(path.join(ROOT, 'bus_visualization/dist/data/eligible_routes.json'), 'utf8'));
  const fares = JSON.parse(readFileSync(path.join(ROOT, 'bus_visualization/dist/data/fare_intervals.json'), 'utf8'));
  const fareMap = new Map(fares.directions.map(entry => [entry.route_key, entry]));
  const index = planner.buildIndex(
    routes, fareMap,
    stop => `${stop.name}|${stop.longitude.toFixed(5)},${stop.latitude.toFixed(5)}`
  );
  // 具体数字随线路数据变化，这里校验的是自洽关系：每个能参与查询的方向，
  // 要么进索引，要么被列入排除清单（未标注 1 元区间）。
  const queryable = routes.filter(route =>
    ['fixed_zero', 'fixed_one', 'starts_at_one'].includes(route.fare_type) &&
    Array.isArray(route.stops) && route.stops.length >= 2);
  assert.equal(index.routes.size + index.excluded.length, queryable.length);
  assert.ok(index.excluded.length > 0);
  assert.ok(index.stopsByGroup.size > 5000);
  assert.ok(index.groupPositions.size > 5000);
  const annotatedCount = routes.filter(route => route.fare_type === 'starts_at_one').length;
  assert.ok(index.excluded.length < annotatedCount, '部分分段线路已标注 1 元区间');

  const origin = '荣乐路洞泾路|121.25749,31.01728';
  const destination = '新松江路滨湖路|121.21085,31.03881';
  const wide = planner.findItineraries(index, origin, destination, { maxTransfers: 1, walkMeters: 500 });
  assert.ok(wide.length > 1);
  assert.equal(wide[0].shortest, true, '第一条应是里程较短的方案');
  assert.ok(wide.some(item => item.legs.length > 1));
  assert.ok(wide.every(item => transfersOf(item).every(walk => walk.meters <= 500)));
  assert.ok(wide.every(item => item.totalFare === 1), '一次换乘的两段行程按优惠仍是 1 元');

  // 放开换乘次数后能多出更长的联程，但全程票价依旧是 1 元。
  const open = planner.findItineraries(index, origin, destination, { walkMeters: 500 });
  const maxCappedLegs = Math.max(...wide.map(item => item.legs.length));
  assert.ok(Math.max(...open.map(item => item.legs.length)) > maxCappedLegs, '不限换乘应能找到段数更多的方案');
  assert.ok(open.every(item => item.totalFare <= 1));
  assert.ok(open.every(item => item.legs.every(leg => leg.fare === 0 || leg.fare === 1)));

  // 收紧步行上限后，所有换乘步行都在新上限内。
  const tight = planner.findItineraries(index, origin, destination, { maxTransfers: 1, walkMeters: 120 });
  assert.ok(tight.every(item => transfersOf(item).every(walk => walk.meters <= 120)));

  // 上限为 0 时退化为只允许同站换乘。
  const sameOnly = planner.findItineraries(index, origin, destination, { maxTransfers: 1, walkMeters: 0 });
  assert.ok(sameOnly.length > 0);
  assert.ok(sameOnly.every(item => transfersOf(item).every(walk => walk.meters === 0 && walk.sameStation)));

  // limit 生效，排序口径可切换。
  const capped = planner.findItineraries(index, origin, destination, { maxTransfers: 1, limit: 3 });
  assert.ok(capped.length <= 3);
  const byStops = planner.findItineraries(index, origin, destination, { maxTransfers: 1, rankBy: 'stops' });
  assert.equal(byStops[0].stopCount, Math.min(...byStops.map(item => item.stopCount)));
  const byDistance = planner.findItineraries(index, origin, destination, { maxTransfers: 1, rankBy: 'distance' });
  assert.equal(byDistance[0].effectiveMeters, Math.min(...byDistance.map(item => item.effectiveMeters)));
});

// 一条线已经能直达时，把同一段拆成两段“换乘”的伪方案不再展示。
test('a direct ride hides the fake transfer built from the same ride', () => {
  const index = build([
    makeRoute('直达线', 'r1', [spot('A', 0, 0), spot('M', 1000, 0), spot('B', 2000, 0)], 'fixed_one'),
    makeRoute('接力一', 'r2', [spot('A', 0, 0), spot('M', 1000, 0)], 'fixed_one'),
    makeRoute('接力二', 'r3', [spot('M', 1000, 0), spot('B', 2000, 0)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, 'A', 'B');
  assert.equal(results.length, 1, '直达存在时不应再给出拆段换乘的方案');
  assert.equal(results[0].legs.length, 1);
  assert.equal(results[0].legs[0].lineName, '直达线');
  assert.equal(results[0].walkMeters, 0);
  assert.equal(results[0].totalFare, 1);
});

// 换乘确实能明显缩短里程时，绕远直达仍作为备选保留，换乘方案也要展示。
test('a transfer that clearly saves distance is kept alongside the direct ride', () => {
  const index = build([
    // 绕远直达：3 站 5760 米。
    makeRoute('绕远线', 'r1', [
      spot('A', 0, 0), spot('X', 1500, 1200), spot('Y', 3000, 2400), spot('B', 4500, 3600)
    ], 'fixed_one'),
    // 换乘快线：两段共 2000 米。
    makeRoute('快线一', 'r2', [spot('A', 0, 0), spot('M', 1000, 0)], 'fixed_one'),
    makeRoute('快线二', 'r3', [spot('M', 1000, 0), spot('B', 2000, 0)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, 'A', 'B');
  assert.ok(results.length >= 2, '明显更短的换乘方案必须保留');
  const fastest = results[0];
  assert.equal(fastest.legs.length, 2);
  assert.ok(fastest.travelMeters < 2500, `换乘方案应明显更短，实际 ${fastest.travelMeters} 米`);
  assert.ok(results.some(item => item.legs.length === 1), '绕远直达仍作为备选保留');
  assert.ok(results.every(item => item.totalFare === 1));
});

// 直达存在时，“只坐一个子段再走几百米”的方案不再展示。
test('a partial ride plus a walk is hidden when a direct ride exists', () => {
  const index = build([
    makeRoute('直达线', 'r1', [spot('A', 0, 0), spot('B', 2000, 0)], 'fixed_one'),
    makeRoute('半程线', 'r2', [spot('A', 0, 0), spot('P', 1600, 0)], 'fixed_one'),
    makeRoute('终点线', 'r3', [spot('B', 2000, 0), spot('C', 3000, 0)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, 'A', 'B', { walkMeters: 500 });
  assert.equal(results.length, 1);
  assert.equal(results[0].legs.length, 1);
  assert.equal(results[0].legs[0].lineName, '直达线');
  assert.equal(results[0].walkMeters, 0);
});

// 没有直达方案时，步行接驳仍然是唯一可行解，必须照常给出。
test('a walk plan is still offered when no direct ride exists', () => {
  const index = build([
    makeRoute('半程线', 'r2', [spot('A', 0, 0), spot('P', 1600, 0)], 'fixed_one'),
    makeRoute('终点线', 'r3', [spot('B', 2000, 0), spot('C', 3000, 0)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, 'A', 'B', { walkMeters: 500 });
  assert.ok(results.length >= 1);
  assert.equal(results[0].legs[0].lineName, '半程线');
  const endWalk = results[0].walks.find(walk => walk.kind === 'destination');
  assert.ok(endWalk, '缺少直达时应给出步行接驳方案');
  assert.ok(endWalk.meters > 300 && endWalk.meters <= 500);
});

// 换乘方案各段连起来正好是直达线路走过的一段（同一走廊上换车），一律不展示，
// 即使换乘点需要走一百多米、里程上还有几十米差异。
test('a transfer that only splits the direct corridor is dropped', () => {
  const index = build([
    makeRoute('直达线', 'r1', [
      spot('A', 0, 0), spot('M', 1000, 0), spot('N', 1500, 0), spot('B', 2000, 0)
    ], 'fixed_one'),
    // 接力线走同一条走廊，站牌位置略有偏差。
    makeRoute('接力线前段', 'r2', [spot('A', 10, 0), spot('M', 1010, 0)], 'fixed_one'),
    makeRoute('接力线后段', 'r3', [spot('N', 1510, 0), spot('B', 2010, 0)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, 'A', 'B');
  assert.equal(results.length, 1, '同走廊换乘的拆段方案不该出现');
  assert.equal(results[0].legs.length, 1);
  assert.equal(results[0].legs[0].lineName, '直达线');
});

// 真正的分段计价线路换乘是必要的：各段不在同一条直达走廊上，方案要保留。
test('a transfer between different corridors is kept', () => {
  const index = build([
    makeRoute('绕远线', 'r1', [
      spot('A', 0, 0), spot('X', 1500, 1200), spot('Y', 3000, 2400), spot('B', 4500, 3600)
    ], 'fixed_one'),
    makeRoute('快线一', 'r2', [spot('A', 0, 0), spot('M', 1000, 0)], 'fixed_one'),
    makeRoute('快线二', 'r3', [spot('M', 1000, 0), spot('B', 2000, 0)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, 'A', 'B');
  assert.ok(results.length >= 2, '不同走廊之间的换乘必须保留');
  assert.equal(results[0].legs.length, 2);
  assert.ok(results[0].travelMeters < 2500);
});

// 真实数据：曹杨路兰溪路 → 中山北路中潭路，1 元直达，不应再出现换乘或步行半段。
test('real data keeps only the one-yuan direct ride on 陆安线', () => {
  const routes = JSON.parse(readFileSync(path.join(ROOT, 'bus_visualization/dist/data/eligible_routes.json'), 'utf8'));
  const fares = JSON.parse(readFileSync(path.join(ROOT, 'bus_visualization/dist/data/fare_intervals.json'), 'utf8'));
  const fareMap = new Map(fares.directions.map(entry => [entry.route_key, entry]));
  const index = planner.buildIndex(
    routes, fareMap,
    stop => `${stop.name}|${stop.longitude.toFixed(5)},${stop.latitude.toFixed(5)}`
  );
  const origin = '曹杨路兰溪路|121.41331,31.24057';
  const destination = '中山北路中潭路|121.43945,31.25508';
  const results = planner.findItineraries(index, origin, destination, { walkMeters: 500 });
  assert.equal(results.length, 1, `该段应只显示 1 元直达，实际 ${results.length} 条`);
  const direct = results[0];
  assert.equal(direct.legs.length, 1);
  assert.equal(direct.transfers, 0);
  assert.equal(direct.walkMeters, 0);
  assert.equal(direct.totalFare, 1);
  assert.equal(direct.legs[0].fromStopName, '曹杨路兰溪路');
  assert.equal(direct.legs[0].toStopName, '中山北路中潭路');
  assert.equal(direct.legs[0].fare, 1);
});

// 真实数据上跑一批随机 OD：每段都在 1 元区间内，换乘不限，全程只花 1 元。
test('real-data trips never exceed one yuan per leg or one yuan overall', () => {
  const routes = JSON.parse(readFileSync(path.join(ROOT, 'bus_visualization/dist/data/eligible_routes.json'), 'utf8'));
  const fares = JSON.parse(readFileSync(path.join(ROOT, 'bus_visualization/dist/data/fare_intervals.json'), 'utf8'));
  const fareMap = new Map(fares.directions.map(entry => [entry.route_key, entry]));
  const fareTypeByKey = new Map(routes.map(route => [planner.routeKeyOf(route), route.fare_type]));
  const index = planner.buildIndex(
    routes, fareMap,
    stop => `${stop.name}|${stop.longitude.toFixed(5)},${stop.latitude.toFixed(5)}`
  );
  const groupIds = [...index.groupPositions.keys()];
  let seed = 20261125;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const centre = id => index.groupPositions.get(id).center;
  const EARTH = 6371000, RAD = Math.PI / 180;
  const gap = (a, b) => {
    const dLat = (b[0] - a[0]) * RAD, dLng = (b[1] - a[1]) * RAD;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.sin(dLng / 2) ** 2;
    return 2 * EARTH * Math.asin(Math.sqrt(h));
  };
  const pairs = [];
  while (pairs.length < 60) {
    const a = groupIds[Math.floor(rnd() * groupIds.length)];
    const b = groupIds[Math.floor(rnd() * groupIds.length)];
    if (a !== b && gap(centre(a), centre(b)) < 25000) pairs.push([a, b]);
  }
  let checked = 0;
  let multiLeg = 0;
  pairs.forEach(([a, b]) => {
    const results = planner.findItineraries(index, a, b, { walkMeters: 500, limit: 10 });
    results.forEach(itinerary => {
      checked += 1;
      assert.ok(itinerary.legs.length >= 1);
      assert.ok(itinerary.legs.length <= planner.UNLIMITED_TRANSFER_CAP + 1);
      assert.equal(itinerary.transfers, itinerary.legs.length - 1);
      const paid = itinerary.legs.reduce((total, leg) => {
        assert.ok(leg.fare === 0 || leg.fare === 1, `段票价必须为 0 或 1，实际 ${leg.fare}`);
        // 分段线路的每一段都必须在标注的 1 元区间内。
        if (fareTypeByKey.get(leg.routeKey) === 'starts_at_one') {
          const entry = fareMap.get(leg.routeKey);
          const annotated = Number(entry.stops[leg.fromSequence - 1].farthest_sequence);
          assert.ok(annotated >= leg.toSequence, `${leg.lineName} ${leg.fromSequence}->${leg.toSequence} 越过 1 元区间 ${annotated}`);
        }
        return total + leg.fare;
      }, 0);
      assert.equal(itinerary.totalFare, Math.max(0, paid - itinerary.transfers));
      assert.ok(itinerary.totalFare <= 1, `全程应不超过 1 元，实际 ${itinerary.totalFare}`);
      assert.ok(transfersOf(itinerary).every(walk => walk.meters <= 500));
      if (itinerary.legs.length > 1) multiLeg += 1;
    });
  });
  assert.ok(checked > 100, `应校验到足够多的方案，实际 ${checked} 条`);
  assert.ok(multiLeg > 15, '不限换乘时应出现大量联程方案');
  // 冗余方案已被过滤：同一次查询里不应同时出现“直达”和它被拆成的伪换乘。
  pairs.forEach(([a, b]) => {
    const results = planner.findItineraries(index, a, b, { walkMeters: 500, limit: 10 });
    const direct = results.find(item => item.legs.length === 1 && item.walkMeters === 0);
    if (!direct) return;
    const split = results.find(item => item.legs.length > 1 && item.stopCount === direct.stopCount &&
      item.travelMeters <= direct.travelMeters * 1.05);
    assert.ok(!split, `直达方案存在时不应出现等价的拆段换乘：${a} → ${b}`);
  });
});

// 同一条走廊上的两部车：合并成一条方案，并在方案里给出可切换的线路。
test('two buses on the same corridor become one plan with a switchable line', () => {
  const index = build([
    makeRoute('主线', 'r1', [spot('A', 0, 0), spot('M', 900, 0), spot('B', 1800, 0)], 'fixed_one'),
    // 分支线站表略有不同，但走的是同一条路、同一走向。
    makeRoute('支线', 'r2', [spot('A', 3, 2), spot('X', 600, 0), spot('M', 900, 1), spot('B', 1800, 2)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, 'A', 'B');
  assert.equal(results.length, 1, `同走廊的两部车应合并成一条，实际 ${results.length} 条`);
  const alternatives = results[0].legs[0].alternatives;
  assert.ok(alternatives.length >= 2, '方案里应能切换到另一条车');
  const names = alternatives.map(item => item.lineName);
  assert.ok(names.includes('主线') && names.includes('支线'), `可切换线路应含两条，实际 ${names.join('、')}`);
});

// 绕到别的路再拐出、停靠在对向的车，不算同一条走廊。
test('a bus that detours and stops on the opposite side is not the same corridor', () => {
  const index = build([
    makeRoute('直线车', 'r1', [spot('A', 0, 0), spot('B', 2000, 0)], 'fixed_one'),
    // 从 A 拐进另一条路再绕回来，终点停在路对侧。
    makeRoute('绕行车', 'r2', [spot('A', 0, 0), spot('C', 900, 600), spot('D', 2000, 400), spot('B', 2000, 0)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, 'A', 'B');
  const names = results.flatMap(item => item.legs.map(leg => leg.lineName));
  assert.ok(names.includes('直线车'), '直线车应出现');
  // 绕行车即使出现在结果里，也不能被当成直线车的“可切换线路”。
  results.forEach(item => {
    const alternatives = item.legs[0].alternatives || [];
    assert.ok(!alternatives.some(option => option.lineName === '绕行车'),
      '走向不同的车不应出现在可切换线路里');
  });
});

// 对向换乘：站台分列马路两侧时，过街距离必须计入换乘步行。
test('an opposite-direction transfer counts the crossing distance', () => {
  const index = build([
    // 往东开，在中潭路北侧站台下车。
    makeRoute('东行线', 'r1', [spot('起点', 0, 0), spot('中潭路', 1000, 0)], 'fixed_one'),
    // 西行线在马路南侧 40 米处有站台，往西开；换乘要过街。
    makeRoute('西行线', 'r2', [spot('中潭路', 1000, -40), spot('终点', 200, -40)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, '起点', '终点', { walkMeters: 500 });
  const transfering = results.find(item => item.legs.length === 2);
  assert.ok(transfering, '应存在一段换乘方案');
  const walk = transfersOf(transfering)[0];
  assert.ok(walk.meters > 0, `对向换乘应有步行距离，实际 ${walk.meters} 米`);
  assert.ok(walk.opposite === true, '应标记为对向换乘');
  assert.ok(walk.meters >= 35, `过街距离应接近两个站台的实测距离，实际 ${walk.meters} 米`);
});

// 同向换乘不额外增加步行。
test('a same-direction transfer keeps the transfer walk at zero', () => {
  const index = build([
    makeRoute('东行线', 'r1', [spot('起点', 0, 0), spot('中潭路', 1000, 0)], 'fixed_one'),
    makeRoute('接驳线', 'r2', [spot('中潭路', 1000, 0), spot('终点', 2000, 0)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, '起点', '终点', { walkMeters: 500 });
  const transfering = results.find(item => item.legs.length === 2);
  assert.ok(transfering, '应存在一段换乘方案');
  const walk = transfersOf(transfering)[0];
  assert.equal(walk.meters, 0, '同向换乘不应增加步行');
  assert.ok(!walk.opposite, '同向换乘不应标记为对向');
});

// 切换线路后，方案指标与换乘步行都要跟着重算。
test('swapping a leg updates the plan metrics', () => {
  const index = build([
    makeRoute('主线', 'r1', [spot('A', 0, 0), spot('M', 900, 0), spot('B', 1800, 0)], 'fixed_one'),
    makeRoute('支线', 'r2', [spot('A', 3, 2), spot('X', 600, 0), spot('M', 900, 1), spot('B', 1800, 2)], 'fixed_one')
  ]);
  const results = planner.findItineraries(index, 'A', 'B');
  const plan = results[0];
  const alternativeIndex = plan.legs[0].alternatives.findIndex(item => item.lineName === '支线');
  assert.ok(alternativeIndex > 0, '应能找到支线');
  const swapped = planner.swapLegAlternative(index, plan, 0, alternativeIndex);
  assert.equal(swapped.legs[0].lineName, '支线');
  assert.equal(swapped.legs[0].stopCount, plan.legs[0].stopCount + 1, '支线多一站，站数应随之变化');
  assert.equal(swapped.stopCount, plan.stopCount + 1);
  assert.equal(swapped.totalFare, plan.totalFare);
});
