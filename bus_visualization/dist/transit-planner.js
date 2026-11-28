/* 起终点公交联程查询：纯计算，不依赖 DOM，可在浏览器与 Node 中复用。 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TransitPlanner = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const EARTH_RADIUS_METERS = 6371000;
  const DEGREE_METERS = 111320;
  // 上海约北纬 31 度，用于把米换算成经度网格边长。
  const LONGITUDE_RATIO = Math.cos(31 * Math.PI / 180);
  // 换乘步行上限：两个不同站点直线距离在此范围内即可换乘，同一大站始终按 0 米算。
  const DEFAULT_TRANSFER_WALK_METERS = 500;
  // 上海公交换乘优惠：每次换乘减 1 元，因此每段都落在 1 元区间时全程只花 1 元。
  const TRANSFER_DISCOUNT_YUAN = 1;
  // “不限换乘”时的内部段数上限，保证搜索规模和时间可控。
  const MAX_LEGS_WHEN_UNLIMITED = 6;
  // 单次查询的时间预算（毫秒），超时就用已经找到的方案。
  const MAX_SEARCH_MS = 1500;
  const WALK_PENALTY = 2;    // 排序时 1 米步行折算 2 米乘车里程
  const STOP_METERS = 300;   // 综合代价里 1 站折算 300 米
  // 换乘一次的真实代价（等车、再检票、不确定性）折算成乘车米数。
  // 没有这一项时，把一段直达拆成两段换乘能“省”几十米里程反而排到直达前面。
  const TRANSFER_PENALTY_METERS = 800;
  // 判定“同一个走廊”的几何容差：两条线在这一段必须几乎重合（米）。
  const CORRIDOR_MAX_DEVIATION_METERS = 45;
  // 走廊比对时的重采样点数。
  const CORRIDOR_SAMPLE_POINTS = 16;
  // 判定“对向换乘”的角度阈值：换乘前后行进方向相差超过这个角，就得走过街。
  const OPPOSITE_TRANSFER_DEGREES = 120;
  // 里程噪声容差：不同线路的折线贴点误差可达数十米，这种差别不算“更短”。
  const DISTANCE_NOISE_METERS = 200;
  const DISTANCE_NOISE_RATIO = 0.05;
  // 判定“明显更短”的门槛：至少要省下这么多里程，才值得多换一次乘。
  const MEANINGFUL_GAIN_METERS = 300;
  const MEANINGFUL_GAIN_RATIO = 0.1;
  // 判定“明显少走路”的门槛（米 / 比例取大者）。
  const MEANINGFUL_WALK_METERS = 150;
  const MEANINGFUL_WALK_RATIO = 0.3;
  const MAX_NEIGHBOURS_PER_GROUP = 24;
  // 分支限界：已找到方案代价的多少倍以内还值得继续展开，越大越接近穷举。
  const COST_BOUND_FACTOR = 1.8;
  const MAX_MEMBERS_PER_GROUP = 6;
  // 判断“这里能否换到别的线路”时最多统计几条线路，够判断即可。
  const MAX_ROUTES_TO_PROBE = 3;
  const PREFIXES_PER_GROUP = 2;
  const MAX_PREFIXES_PER_DEPTH = 800;
  const MAX_CANDIDATES = 30000;

  function routeKeyOf(route) {
    return `${route.source_line_name}|${route.amap_line_id}`;
  }

  function hasCoordinate(stop) {
    return Number.isFinite(stop.latitude) && Number.isFinite(stop.longitude);
  }

  function metersBetween(first, second) {
    const radians = Math.PI / 180;
    const deltaLatitude = (second[0] - first[0]) * radians;
    const deltaLongitude = (second[1] - first[1]) * radians;
    const value = Math.sin(deltaLatitude / 2) ** 2 + Math.cos(first[0] * radians) *
      Math.cos(second[0] * radians) * Math.sin(deltaLongitude / 2) ** 2;
    return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(value)));
  }

  // 站点吸附只做相对比较，用平方度差避免大量三角函数。
  function quickDistance(first, second) {
    const deltaLatitude = first[0] - second[0];
    const deltaLongitude = (first[1] - second[1]) * LONGITUDE_RATIO;
    return deltaLatitude * deltaLatitude + deltaLongitude * deltaLongitude;
  }

  function routeCoordinates(route) {
    if (typeof route.polyline === 'string' && route.polyline.trim()) {
      const points = route.polyline.split(';').map(value => {
        const [longitude, latitude] = value.split(',').map(Number);
        return Number.isFinite(latitude) && Number.isFinite(longitude) ? [latitude, longitude] : null;
      }).filter(Boolean);
      if (points.length > 1) return points;
    }
    return route.stops.filter(hasCoordinate).map(stop => [stop.latitude, stop.longitude]);
  }

  // 折线点与每个站点在折线上的锚点下标，用于裁出某一段的行驶轨迹。
  function routeGeometryIndex(route) {
    const points = routeCoordinates(route);
    const stopCount = Math.max(1, route.stops.length);
    const anchors = new Array(route.stops.length).fill(0);
    if (!points.length) return { points, anchors };
    let cursor = 0;
    route.stops.forEach((stop, index) => {
      if (!hasCoordinate(stop)) { anchors[index] = cursor; return; }
      const target = [stop.latitude, stop.longitude];
      let best = cursor;
      let bestDistance = quickDistance(points[cursor], target);
      // 站点按路线顺序出现，只在前方窗口内搜索，整体接近线性。
      const expectedStep = Math.ceil((points.length - cursor) / stopCount) + 1;
      const limit = Math.min(points.length - 1, cursor + Math.max(60, expectedStep * 4));
      for (let position = cursor + 1; position <= limit; position += 1) {
        const distance = quickDistance(points[position], target);
        if (distance < bestDistance) { bestDistance = distance; best = position; }
      }
      cursor = best;
      anchors[index] = best;
    });
    return { points, anchors };
  }

  // 每站相对首发站的沿线累计里程，同时用于乘车距离与分段票价估算。
  function cumulativeFromGeometry(geometry) {
    const { points, anchors } = geometry;
    if (!points.length) return anchors.map(() => 0);
    const cumulative = [0];
    for (let index = 1; index < points.length; index += 1) {
      cumulative.push(cumulative[index - 1] + metersBetween(points[index - 1], points[index]));
    }
    return anchors.map(anchor => (Number.isInteger(anchor) ? cumulative[anchor] : 0));
  }

  function cumulativeStopMeters(route) {
    return cumulativeFromGeometry(routeGeometryIndex(route));
  }

  // 平面近似距离：走廊比较要跑很多次，用 haversine 太慢。
  function planarMeters(first, second) {
    const deltaNorth = (first[0] - second[0]) * DEGREE_METERS;
    const deltaEast = (first[1] - second[1]) * DEGREE_METERS * LONGITUDE_RATIO;
    return Math.hypot(deltaNorth, deltaEast);
  }

  function planarBearing(first, second) {
    const east = (second[1] - first[1]) * DEGREE_METERS * LONGITUDE_RATIO;
    const north = (second[0] - first[0]) * DEGREE_METERS;
    return Math.atan2(east, north);
  }

  function angleDifference(left, right) {
    const diff = Math.abs(left - right) % (Math.PI * 2);
    return diff > Math.PI ? Math.PI * 2 - diff : diff;
  }

  // 票价模型只描述“这一段是不是 1 元（或免费）”：
  // - 0 元线路：免费；
  // - 固定 1 元线路：全程任意区间都是 1 元；
  // - 1 元起步的分段计价线路：只有该上车站标注了 1 元最远到站、且下车站在标注范围内时算 1 元。
  // 返回 null 表示这条方向无法确认 1 元区间，不参与联程查询。
  function buildFareModel(route, entry, cumulative) {
    if (route.fare_type === 'fixed_zero') return { kind: 'free' };
    if (route.fare_type === 'fixed_one') return { kind: 'whole' };
    const boundaries = new Map();
    if (entry && Array.isArray(entry.stops)) {
      entry.stops.forEach((annotated, index) => {
        const sequence = Number(annotated && annotated.farthest_sequence);
        if (!Number.isInteger(sequence) || sequence <= index + 1) return;
        boundaries.set(index, Math.min(sequence - 1, cumulative.length - 1));
      });
    }
    return boundaries.size ? { kind: 'annotated', boundaries } : null;
  }

  // 乘车段票价：0 元、1 元，或 null（超出 1 元区间，不可用）。
  function fareFor(model, fromIndex, toIndex) {
    if (!model) return null;
    if (model.kind === 'free') return 0;
    if (model.kind === 'whole') return 1;
    const target = model.boundaries.get(fromIndex);
    return target != null && toIndex <= target ? 1 : null;
  }

  function buildIndex(routes, fareEntriesByKey, context) {
    const options = typeof context === 'function' ? { resolveGroupId: context } : (context || {});
    const resolveGroupId = options.resolveGroupId || (() => null);
    const routeMap = new Map();
    const stopsByGroup = new Map();
    const groupPositions = new Map();
    // 站点坐标网格索引：同名站在不同线路上坐标常差几米到几十米，
    // 找“同一处的站”要按坐标邻近查找，不能只按 groupId 精确匹配。
    const stopGrid = new Map();
    // 未标注 1 元区间的分段计价方向，前端可据此提示“该线路暂不参与联程查询”。
    const excluded = [];

    routes.forEach(route => {
      if (!Array.isArray(route.stops) || route.stops.length < 2) return;
      if (!['fixed_zero', 'fixed_one', 'starts_at_one'].includes(route.fare_type)) return;
      const key = routeKeyOf(route);
      const geometry = routeGeometryIndex(route);
      const cumulative = cumulativeFromGeometry(geometry);
      const model = buildFareModel(route, fareEntriesByKey.get(key), cumulative);
      if (!model) {
        excluded.push(key);
        return;
      }
      const stops = route.stops.map((stop, index) => ({
        index,
        name: stop.name,
        coordinate: hasCoordinate(stop) ? [stop.latitude, stop.longitude] : null,
        groupId: resolveGroupId(stop) || `stop:${key}:${index}`,
        metersFromOrigin: cumulative[index] || 0
      }));
      routeMap.set(key, {
        key,
        lineName: route.source_line_name,
        direction: route.direction,
        fareType: route.fare_type,
        model,
        stops,
        geometry,
        routeMeters: cumulative[cumulative.length - 1] || 0
      });
      stops.forEach(stop => {
        if (!stopsByGroup.has(stop.groupId)) stopsByGroup.set(stop.groupId, []);
        stopsByGroup.get(stop.groupId).push({ routeKey: key, stopIndex: stop.index });
        if (!stop.coordinate) return;
        if (!groupPositions.has(stop.groupId)) {
          groupPositions.set(stop.groupId, { center: stop.coordinate, members: [], routes: new Set() });
        }
        const group = groupPositions.get(stop.groupId);
        group.routes.add(key);
        if (group.members.length < MAX_MEMBERS_PER_GROUP &&
          !group.members.some(member => quickDistance(member, stop.coordinate) < 1e-10)) {
          group.members.push(stop.coordinate);
        }
        const cell = stopCellKey(stop.coordinate);
        if (!stopGrid.has(cell)) stopGrid.set(cell, []);
        stopGrid.get(cell).push({ routeKey: key, stopIndex: stop.index, coordinate: stop.coordinate });
      });
    });

    return {
      routes: routeMap,
      stopsByGroup,
      groupPositions,
      stopGrid,
      neighbourCache: new Map(),
      excluded
    };
  }

  // 站点网格：约 0.0015 度（约 160 米）一格，邻域查找覆盖 ±2 格。
  const STOP_CELL_DEGREES = 0.0015;

  function stopCellKey(coordinate) {
    return `${Math.floor(coordinate[0] / STOP_CELL_DEGREES)},${Math.floor(coordinate[1] / STOP_CELL_DEGREES)}`;
  }

  // 找出某个坐标附近的站点（按线路 + 站序返回）。
  function stopsNear(index, coordinate, maxMeters) {
    if (!coordinate || !index.stopGrid) return [];
    const found = [];
    const span = Math.max(1, Math.ceil((maxMeters / DEGREE_METERS) / STOP_CELL_DEGREES) + 1);
    const latCell = Math.floor(coordinate[0] / STOP_CELL_DEGREES);
    const lngCell = Math.floor(coordinate[1] / STOP_CELL_DEGREES);
    for (let dLat = -span; dLat <= span; dLat += 1) {
      for (let dLng = -span; dLng <= span; dLng += 1) {
        const bucket = index.stopGrid.get(`${latCell + dLat},${lngCell + dLng}`);
        if (!bucket) continue;
        bucket.forEach(entry => {
          if (metersBetween(coordinate, entry.coordinate) <= maxMeters) found.push(entry);
        });
      }
    }
    return found;
  }

  function groupGap(first, second) {
    let best = Infinity;
    first.members.forEach(left => {
      second.members.forEach(right => {
        const distance = metersBetween(left, right);
        if (distance < best) best = distance;
      });
    });
    return best;
  }

  // 邻近表：同一大站按 0 米换乘，不同大站只有直线距离在步行上限内才算可达。
  function neighbourTable(index, maxMeters) {
    if (maxMeters <= 0) {
      return {
        around: groupId => [{ groupId, meters: 0 }],
        transferable: new Set(index.groupPositions.keys())
      };
    }
    const cached = index.neighbourCache.get(maxMeters);
    if (cached) return cached;
    const groupIds = [...index.groupPositions.keys()];
    const cellSize = maxMeters / DEGREE_METERS;
    const longitudeCellSize = maxMeters / (DEGREE_METERS * LONGITUDE_RATIO);
    const buckets = new Map();
    const bucketKey = (latCell, lngCell) => `${latCell}|${lngCell}`;
    groupIds.forEach(groupId => {
      const center = index.groupPositions.get(groupId).center;
      const key = bucketKey(Math.floor(center[0] / cellSize), Math.floor(center[1] / longitudeCellSize));
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(groupId);
    });
    const neighbours = new Map();
    // 只有该位置附近确实存在别的线路时才值得下车换乘，用来压缩搜索规模。
    const transferable = new Set();
    groupIds.forEach(groupId => {
      const group = index.groupPositions.get(groupId);
      const latCell = Math.floor(group.center[0] / cellSize);
      const lngCell = Math.floor(group.center[1] / longitudeCellSize);
      const found = [];
      // 网格边长不小于步行上限，因此只需比较相邻 9 格。
      for (let dLat = -1; dLat <= 1; dLat += 1) {
        for (let dLng = -1; dLng <= 1; dLng += 1) {
          const candidates = buckets.get(bucketKey(latCell + dLat, lngCell + dLng));
          if (!candidates) continue;
          candidates.forEach(otherId => {
            if (otherId === groupId) return;
            const other = index.groupPositions.get(otherId);
            // 中心点粗筛后再比较成员站点之间的最短距离。
            if (metersBetween(group.center, other.center) - 250 > maxMeters) return;
            const gap = groupGap(group, other);
            if (gap > maxMeters) return;
            found.push({ groupId: otherId, meters: gap });
          });
        }
      }
      found.sort((left, right) => left.meters - right.meters);
      const kept = found.slice(0, MAX_NEIGHBOURS_PER_GROUP);
      neighbours.set(groupId, kept);
      // 本站已经停靠两条以上线路时同站换乘必然可用；否则再看步行范围内的邻站有没有额外线路。
      if (group.routes.size > 1) {
        transferable.add(groupId);
      } else {
        const union = new Set(group.routes);
        for (const neighbour of kept) {
          if (union.size > MAX_ROUTES_TO_PROBE) break;
          index.groupPositions.get(neighbour.groupId).routes.forEach(routeKey => union.add(routeKey));
        }
        if (union.size > 1) transferable.add(groupId);
      }
    });
    const built = {
      around: groupId => {
        const entries = [{ groupId, meters: 0 }];
        (neighbours.get(groupId) || []).forEach(neighbour => entries.push(neighbour));
        return entries;
      },
      transferable
    };
    index.neighbourCache.set(maxMeters, built);
    return built;
  }

  function describeLeg(record, fromIndex, toIndex) {
    const from = record.stops[fromIndex];
    const to = record.stops[toIndex];
    const rideMeters = Math.max(0, to.metersFromOrigin - from.metersFromOrigin);
    const fare = fareFor(record.model, fromIndex, toIndex);
    return {
      routeKey: record.key,
      lineName: record.lineName,
      direction: record.direction,
      fareType: record.fareType,
      fromGroupId: from.groupId,
      toGroupId: to.groupId,
      fromSequence: fromIndex + 1,
      toSequence: toIndex + 1,
      fromStopName: from.name,
      toStopName: to.name,
      fromCoordinate: from.coordinate,
      toCoordinate: to.coordinate,
      // 线路在该段的进出方向：判断换乘是否需要“过街到对向站台”。
      fromBearing: stopBearing(record, fromIndex),
      toBearing: stopBearing(record, toIndex),
      stopCount: toIndex - fromIndex,
      rideMeters,
      fare
    };
  }

  // 线路在某站的通过方向（弧度，正北为 0，顺时针为正）。
  // 优先用折线切向，折线缺失时退化为相邻站连线。
  function stopBearing(record, stopIndex) {
    const geometry = record.geometry;
    if (geometry && geometry.points.length > 1) {
      const anchor = geometry.anchors[stopIndex];
      if (Number.isInteger(anchor)) {
        const before = geometry.points[Math.max(0, anchor - 1)];
        const after = geometry.points[Math.min(geometry.points.length - 1, anchor + 1)];
        if (before !== after) return planarBearing(before, after);
      }
    }
    const stops = record.stops;
    if (stops.length < 2) return null;
    const before = stops[Math.max(0, stopIndex - 1)];
    const after = stops[Math.min(stops.length - 1, stopIndex + 1)];
    if (!before.coordinate || !after.coordinate || before === after) return null;
    return planarBearing(before.coordinate, after.coordinate);
  }

  function makeItinerary(legs, walks) {
    const rideMeters = legs.reduce((total, leg) => total + leg.rideMeters, 0);
    const walkMeters = walks.reduce((total, walk) => total + walk.meters, 0);
    const stopCount = legs.reduce((total, leg) => total + leg.stopCount, 0);
    const transfers = legs.length - 1;
    const paidFare = legs.reduce((total, leg) => total + (leg.fare || 0), 0);
    // 换乘优惠：每次换乘减 1 元，所以每段都是 1 元时全程只花 1 元；含免费段时最低到 0 元。
    const totalFare = Math.max(0, paidFare - transfers * TRANSFER_DISCOUNT_YUAN);
    // 有效里程把步行按系数折算进里程，避免方案用长距离步行换一点点车上里程。
    const effectiveMeters = rideMeters + walkMeters * WALK_PENALTY;
    return {
      legs,
      walks,
      rideMeters,
      walkMeters,
      travelMeters: rideMeters + walkMeters,
      effectiveMeters,
      stopCount,
      transfers,
      totalFare,
      cost: effectiveMeters + stopCount * STOP_METERS + transfers * TRANSFER_PENALTY_METERS
    };
  }

  function itinerarySignature(itinerary) {
    const legs = itinerary.legs.map(leg => `${leg.routeKey}:${leg.fromSequence}-${leg.toSequence}`).join('>');
    const walks = itinerary.walks.map(walk => `${walk.kind}=${Math.round(walk.meters)}`).join(',');
    return `${legs}|${walks}`;
  }

  function range(list, pick) {
    let min = Infinity;
    let max = -Infinity;
    list.forEach(item => {
      const value = pick(item);
      if (value < min) min = value;
      if (value > max) max = value;
    });
    return { min, max };
  }

  function bestOf(list, comparator) {
    return list.slice().sort(comparator)[0];
  }

  /**
   * 已经入选的 better 是否让 candidate 变成“没必要展示”的方案。
   *
   * 判定同时满足以下几条才算压住（否则两个方案各有长处，都要留着）：
   *   1. better 换乘不比 candidate 多、票价不更贵、步行不多；
   *   2. better 总里程不比 candidate 长（几十米的折线贴点误差不算长短）；
   *   3. 在以上前提下，better 站数也不多，或里程明显更短，或步行明显更少。
   *
   * 这条规则专门用来消灭两类垃圾方案：
   *   - 明明一条线直达，却把同一段拆成“A 线坐两站 + B 线坐一站”的伪换乘；
   *   - 坐到离终点还差一段就下车、再走几百米过去的“半段 + 步行”。
   */
  function isBeatenBy(candidate, better) {
    if (better === candidate) return false;
    if (better.transfers > candidate.transfers) return false;
    if (better.totalFare > candidate.totalFare) return false;
    if (better.walkMeters > candidate.walkMeters) return false;
    const noise = Math.max(DISTANCE_NOISE_METERS, candidate.travelMeters * DISTANCE_NOISE_RATIO);
    if (better.travelMeters > candidate.travelMeters + noise) return false;
    if (better.stopCount <= candidate.stopCount) return true;
    const gain = Math.max(MEANINGFUL_GAIN_METERS, candidate.travelMeters * MEANINGFUL_GAIN_RATIO);
    // 明显更短但站数更多的方案是有效取舍（快车少停但绕远），两种都留着。
    if (better.travelMeters <= candidate.travelMeters - gain && candidate.stopCount >= better.stopCount) return true;
    // 有不走路的选择时，“少坐几站再走几百米”不算优点：
    // 除非步行方案明显更短（换来了真正的距离优势），否则不展示。
    const walkGain = Math.max(MEANINGFUL_WALK_METERS, candidate.walkMeters * MEANINGFUL_WALK_RATIO);
    return better.walkMeters <= candidate.walkMeters - walkGain;
  }

  // 同名站是不是同一个位置：不同线路的同名站坐标会有几十米误差，超出这个距离就不是同一处。
  const SAME_STOP_METERS = 300;

  function sameStopSpot(left, right) {
    if (!left.coordinate || !right.coordinate) return true;
    return metersBetween(left.coordinate, right.coordinate) <= SAME_STOP_METERS;
  }

  /**
   * 两条线在起讫站之间的走廊是否一致。
   *
   * 用途：同一条路常常有两部车（主线 + 分支线）都在跑，中途站表甚至完全一样。
   * 用户看到的应该是「一条方案 + 可切换的线路」，而不是两条几乎一样的方案。
   *
   * 判定条件：
   *   1. 起讫站必须落在同一处（同一物理大站，或相距在容差内的邻近大站）；
   *   2. 中途经过的站允许不同（分支线会多停或少停），只看整体走向；
   *   3. 走向必须一致：两条折线互相贴合（逐点最近距离的平均值在容差内），
   *      并且整体首尾方向相近。
   *      直线走一条与绕到别的路再拐出停靠在对向，走向对不上，不算同一条走廊。
   */
  function sameCorridor(index, left, right) {
    const cacheKey = `${left.routeKey}:${left.fromSequence}-${left.toSequence}|` +
      `${right.routeKey}:${right.fromSequence}-${right.toSequence}`;
    const cached = corridorCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const result = computeSameCorridor(index, left, right);
    corridorCache.set(cacheKey, result);
    return result;
  }

  // 走廊比较结果缓存：同一对线路区间会被反复比较（冗余筛选、归组），缓存能省大量几何计算。
  const corridorCache = new Map();

  function computeSameCorridor(index, left, right) {
    if (!corridorEndpointsNear(index, left, right)) return false;
    const leftRecord = index.routes.get(left.routeKey);
    const rightRecord = index.routes.get(right.routeKey);
    if (!leftRecord || !rightRecord) return false;
    const leftPoints = corridorPoints(leftRecord, left.fromSequence - 1, left.toSequence - 1);
    const rightPoints = corridorPoints(rightRecord, right.fromSequence - 1, right.toSequence - 1);
    if (leftPoints.length < 2 || rightPoints.length < 2) return false;
    // 整体首尾方向：一条绕远路再拐出的线，首尾朝向也会明显不同。
    if (!sameCorridorDirection(leftPoints, rightPoints)) return false;
    const leftSample = resampleByLength(leftPoints, CORRIDOR_SAMPLE_POINTS);
    const rightSample = resampleByLength(rightPoints, CORRIDOR_SAMPLE_POINTS);
    // 双向最近距离的平均值：任一侧明显偏离另一侧都不算同走廊。
    const leftToRight = averageNearestDistance(leftSample, rightSample);
    const rightToLeft = averageNearestDistance(rightSample, leftSample);
    return (leftToRight + rightToLeft) / 2 <= CORRIDOR_MAX_DEVIATION_METERS;
  }

  // 起讫大站是否算同一处：同一 groupId，或两组大站中心相距在容差内。
  const CORRIDOR_GROUP_TOLERANCE_METERS = 60;

  function corridorEndpointsNear(index, left, right) {
    if (left.fromGroupId === right.fromGroupId && left.toGroupId === right.toGroupId) return true;
    // 优先按实际站点坐标判断：同名站在不同线路上坐标会有几十米误差。
    if (left.fromCoordinate && right.fromCoordinate &&
      left.toCoordinate && right.toCoordinate) {
      return metersBetween(left.fromCoordinate, right.fromCoordinate) <= CORRIDOR_GROUP_TOLERANCE_METERS &&
        metersBetween(left.toCoordinate, right.toCoordinate) <= CORRIDOR_GROUP_TOLERANCE_METERS;
    }
    const leftFrom = index.groupPositions.get(left.fromGroupId)?.center;
    const rightFrom = index.groupPositions.get(right.fromGroupId)?.center;
    const leftTo = index.groupPositions.get(left.toGroupId)?.center;
    const rightTo = index.groupPositions.get(right.toGroupId)?.center;
    if (!leftFrom || !rightFrom || !leftTo || !rightTo) return false;
    return metersBetween(leftFrom, rightFrom) <= CORRIDOR_GROUP_TOLERANCE_METERS &&
      metersBetween(leftTo, rightTo) <= CORRIDOR_GROUP_TOLERANCE_METERS;
  }

  // 首尾朝向是否相近：容差 60 度，超出说明一条绕到了别的路上。
  const CORRIDOR_DIRECTION_TOLERANCE_DEGREES = 60;

  function sameCorridorDirection(leftPoints, rightPoints) {
    const leftBearing = planarBearing(leftPoints[0], leftPoints[leftPoints.length - 1]);
    const rightBearing = planarBearing(rightPoints[0], rightPoints[rightPoints.length - 1]);
    if (!Number.isFinite(leftBearing) || !Number.isFinite(rightBearing)) return true;
    return angleDifference(leftBearing, rightBearing) <= CORRIDOR_DIRECTION_TOLERANCE_DEGREES * Math.PI / 180;
  }

  // 每个采样点到另一组采样点的最近距离的平均值。
  function averageNearestDistance(source, target) {
    if (!source.length || !target.length) return Infinity;
    let total = 0;
    for (const point of source) {
      let best = Infinity;
      for (const other of target) {
        const distance = planarMeters(point, other);
        if (distance < best) best = distance;
      }
      total += best;
    }
    return total / source.length;
  }

  // 取出某条线路在两个站之间的折线片段（含起讫站），按行驶方向排列。
  function corridorPoints(record, fromIndex, toIndex) {
    const geometry = record.geometry;
    if (!geometry || !geometry.points.length) return [];
    const forward = fromIndex <= toIndex;
    const low = forward ? fromIndex : toIndex;
    const high = forward ? toIndex : fromIndex;
    const start = geometry.anchors[low] ?? 0;
    const end = geometry.anchors[high] ?? 0;
    const slice = geometry.points.slice(Math.min(start, end), Math.max(start, end) + 1);
    // 反向行驶时折线要倒过来，否则比较走向会得出“完全相反”的错误结论。
    if (!forward) slice.reverse();
    const from = record.stops[fromIndex]?.coordinate;
    const to = record.stops[toIndex]?.coordinate;
    if (from) slice.unshift(from);
    if (to) slice.push(to);
    return slice;
  }

  // 按累计里程等距重采样，便于比较两段折线的走向。
  function resampleByLength(points, count) {
    if (points.length < 2) return points.slice();
    const cumulative = [0];
    for (let index = 1; index < points.length; index += 1) {
      cumulative.push(cumulative[index - 1] + planarMeters(points[index - 1], points[index]));
    }
    const total = cumulative[cumulative.length - 1];
    if (total <= 0) return [points[0], points[points.length - 1]];
    const result = [];
    let cursor = 0;
    for (let step = 0; step < count; step += 1) {
      const target = total * step / (count - 1);
      while (cursor < cumulative.length - 2 && cumulative[cursor + 1] < target) cursor += 1;
      const segmentStart = cumulative[cursor];
      const segmentLength = cumulative[cursor + 1] - segmentStart;
      const ratio = segmentLength > 0 ? (target - segmentStart) / segmentLength : 0;
      const first = points[cursor];
      const second = points[cursor + 1];
      result.push([
        first[0] + (second[0] - first[0]) * ratio,
        first[1] + (second[1] - first[1]) * ratio
      ]);
    }
    return result;
  }

  // 判定“两个方向是否相反”：角度差超过阈值即为对向。
  function isOppositeBearing(incoming, outgoing) {
    if (incoming == null || outgoing == null) return false;
    return angleDifference(incoming, outgoing) > OPPOSITE_TRANSFER_DEGREES * Math.PI / 180;
  }

  /**
   * 换乘是否需要“过街到对向站台”。
   *
   * 上海很多大站的上下行站台分列马路两侧，同名不同向。上一趟车往北、下一趟往南，
   * 中间要走过街（几十米），这段路必须计入换乘步行，否则方案会显得比实际轻松。
   */
  function isOppositeTransfer(previousLeg, nextLeg) {
    if (!previousLeg || !nextLeg) return false;
    return isOppositeBearing(previousLeg.toBearing, nextLeg.fromBearing);
  }

  /**
   * 两个方案是否走同一条走廊（逐段比较）。
   *
   * 段数必须一样，每一段的起讫大站落在同一处、走向一致，才算同一条走廊。
   */
  function sameItineraryCorridor(index, left, right) {
    if (!left || !right) return false;
    if (left.legs.length !== right.legs.length) return false;
    for (let position = 0; position < left.legs.length; position += 1) {
      if (!sameCorridor(index, left.legs[position], right.legs[position])) return false;
    }
    return true;
  }

  // 归组用逐段比较走廊几何；候选集已由「段数 + 首末大站」在展开阶段天然收敛，
  // 不再需要额外的粗分桶。

  /**
   * 同一条走廊上的多部车合并成一条方案。
   *
   * 同一条路常常主线与分支线都在跑，起讫站一致、走向一致，中途站表可能不同。
   * 用户看到的是「一条方案 + 可切换的线路」，而不是几条几乎一样的方案。
   * 合并保留组内代价最低的那条作为主方案。
   */
  function mergeCorridorVariants(index, list) {
    if (list.length < 2) return list;
    // 输入已经过冗余筛选，条数不多，直接两两比较即可；
    // 走廊比较结果有缓存，重复比较不会重复算几何。
    const groups = [];
    list.forEach(item => {
      let target = null;
      for (const group of groups) {
        if (!sameItineraryCorridor(index, group.rep, item)) continue;
        target = group;
        break;
      }
      if (target) {
        // 同一趟车只保留代价最低的那份，避免同一班车因步行差异重复出现。
        const existing = target.byRoute.get(item.legs[0].routeKey);
        if (!existing) {
          target.byRoute.set(item.legs[0].routeKey, item);
          target.members.push(item);
        } else if (item.cost < existing.cost) {
          target.byRoute.set(item.legs[0].routeKey, item);
          target.members[target.members.indexOf(existing)] = item;
        }
      } else {
        groups.push({
          rep: item,
          members: [item],
          byRoute: new Map([[item.legs[0].routeKey, item]])
        });
      }
    });
    return groups.map(group => {
      const ordered = group.members.slice().sort((left, right) =>
        left.cost - right.cost || itinerarySignature(left).localeCompare(itinerarySignature(right)));
      return ordered[0];
    });
  }

  /**
   * 同一段还有哪些车可以坐（换一条线路，起点终点不变）。
   *
   * 判定条件与“同走廊”一致：起讫落在同一处、走向一致（折线贴合、方向相近）。
   * “一个在路上直线，另一个拐到别的路再拐出、停靠在对向”走向对不上，不算。
   * 票价不满足 1 元区间的线路不列出来（换过去会超出 1 元）。
   */
  function legAlternatives(index, leg) {
    const cacheKey = `${leg.routeKey}|${leg.fromSequence}|${leg.toSequence}`;
    if (alternativeCache.has(cacheKey)) return alternativeCache.get(cacheKey);
    const result = [];
    // 起讫站按坐标邻近找：同名站在不同线路上坐标会差几米到几十米。
    const fromCandidates = stopsNear(index, leg.fromCoordinate, CORRIDOR_GROUP_TOLERANCE_METERS);
    const toCandidates = stopsNear(index, leg.toCoordinate, CORRIDOR_GROUP_TOLERANCE_METERS);
    if (!fromCandidates.length || !toCandidates.length) {
      alternativeCache.set(cacheKey, result);
      return result;
    }
    const toByRoute = new Map();
    toCandidates.forEach(entry => {
      if (!toByRoute.has(entry.routeKey)) toByRoute.set(entry.routeKey, []);
      toByRoute.get(entry.routeKey).push(entry.stopIndex);
    });
    fromCandidates.forEach(entry => {
      if (entry.routeKey === leg.routeKey) return;
      const record = index.routes.get(entry.routeKey);
      if (!record) return;
      const stops = toByRoute.get(entry.routeKey);
      if (!stops) return;
      // 终点必须在上车点之后，取最近的一个站。
      const toIndex = stops.filter(index2 => index2 > entry.stopIndex).sort((a, b) => a - b)[0];
      if (toIndex == null) return;
      // 换过去也要落在 1 元（或免费）区间内。
      if (fareFor(record.model, entry.stopIndex, toIndex) == null) return;
      const candidate = describeLeg(record, entry.stopIndex, toIndex);
      if (!sameCorridor(index, leg, candidate)) return;
      result.push(candidate);
    });
    result.sort((left, right) => left.rideMeters - right.rideMeters ||
      left.stopCount - right.stopCount || left.routeKey.localeCompare(right.routeKey));
    alternativeCache.set(cacheKey, result);
    return result;
  }

  const alternativeCache = new Map();

  // 给方案里的每一段挂上「还可以换哪条车」，前端据此渲染下拉列表。
  function attachAlternatives(index, list) {
    list.forEach(itinerary => {
      itinerary.legs.forEach((leg, position) => {
        const alternatives = legAlternatives(index, leg);
        // 下拉列表里也要包含当前这条线路，方便用户切回去。
        const options = [leg].concat(alternatives.filter(item => item.routeKey !== leg.routeKey));
        leg.alternatives = options;
        leg.alternativeCount = options.length;
      });
    });
    return list;
  }

  /**
   * 把某一段换成另一条车，并重算整条方案的指标与相邻的换乘步行。
   */
  function swapLegAlternative(index, itinerary, legIndex, alternativeIndex) {
    const leg = itinerary.legs[legIndex];
    if (!leg || !Array.isArray(leg.alternatives)) return itinerary;
    const alternative = leg.alternatives[alternativeIndex];
    if (!alternative) return itinerary;
    const legs = itinerary.legs.slice();
    legs[legIndex] = alternative;
    const walks = recomputeWalks(itinerary, legs);
    const summary = summarizeItinerary(legs, walks);
    const merged = Object.assign({}, itinerary, summary, { legs, walks });
    // 其他段的备选线路与本次替换无关，沿用原列表；被替换的段保留自己的备选列表，
    // 这样用户还能在同一段的其他线路之间继续切换。
    merged.legs.forEach((item, position) => {
      if (position === legIndex) {
        item.alternatives = leg.alternatives;
        item.alternativeCount = leg.alternativeCount;
        return;
      }
      const source = itinerary.legs[position];
      item.alternatives = source.alternatives || [item];
      item.alternativeCount = item.alternatives.length;
    });
    return merged;
  }

  // 换乘步行需要跟着新的一段重算：上下车站换了，过街距离也要跟着变。
  function recomputeWalks(itinerary, legs) {
    const walks = itinerary.walks.map(walk => Object.assign({}, walk));
    const transfers = walks.filter(walk => walk.kind === 'transfer');
    legs.forEach((leg, position) => {
      if (position > 0) {
        const walk = transfers[position - 1];
        if (!walk) return;
        walk.toName = leg.fromStopName;
        walk.toCoordinate = leg.fromCoordinate;
      }
      if (position < legs.length - 1) {
        const walk = transfers[position];
        if (!walk) return;
        walk.fromName = leg.toStopName;
        walk.fromCoordinate = leg.toCoordinate;
      }
    });
    // 对向站台之间要过街，这段距离必须计入换乘步行。
    transfers.forEach((walk, position) => {
      const previous = legs[position];
      const next = legs[position + 1];
      if (!previous || !next) return;
      const opposite = isOppositeTransfer(previous, next);
      walk.opposite = opposite;
      if (opposite && walk.fromCoordinate && walk.toCoordinate) {
        walk.meters = Math.max(walk.meters, metersBetween(walk.fromCoordinate, walk.toCoordinate));
      }
      walk.sameStation = walk.meters === 0;
    });
    return walks;
  }

  // 汇总一段方案的各项指标（换车后重新计算）。
  function summarizeItinerary(legs, walks) {
    const rideMeters = legs.reduce((total, leg) => total + leg.rideMeters, 0);
    const walkMeters = walks.reduce((total, walk) => total + walk.meters, 0);
    const stopCount = legs.reduce((total, leg) => total + leg.stopCount, 0);
    const transfers = legs.length - 1;
    const paidFare = legs.reduce((total, leg) => total + (leg.fare || 0), 0);
    const totalFare = Math.max(0, paidFare - transfers * TRANSFER_DISCOUNT_YUAN);
    const effectiveMeters = rideMeters + walkMeters * WALK_PENALTY;
    return {
      rideMeters,
      walkMeters,
      travelMeters: rideMeters + walkMeters,
      effectiveMeters,
      stopCount,
      transfers,
      totalFare,
      cost: effectiveMeters + stopCount * STOP_METERS + transfers * TRANSFER_PENALTY_METERS
    };
  }

  /**
   * candidate 是不是 direct 的“拆段版”。
   *
   * 场景：一趟车本来能从起点直接坐到终点，规划却把它拆成“A 线坐两站 → 换乘 → B 线坐一站”。
   * 各段站名连起来正好是直达线路走过的一段，属于同一条走廊上换车，
   * 现实中没人会这么坐，所以这种方案一律不展示——不管里程差几十米还是换乘点要步行。
   */
  function isSplitOfDirect(candidate, directRouteKey, index) {
    if (!directRouteKey || candidate.legs.length < 2) return false;
    const directRouteRecord = index.routes.get(directRouteKey);
    if (!directRouteRecord) return false;
    // 把 candidate 的各段站名按顺序拼成一条完整路径（相邻段的交接站只算一次）。
    const path = [];
    for (const leg of candidate.legs) {
      const record = index.routes.get(leg.routeKey);
      if (!record) return false;
      for (let sequence = leg.fromSequence; sequence <= leg.toSequence; sequence += 1) {
        const stop = record.stops[sequence - 1];
        if (!stop) return false;
        const previous = path[path.length - 1];
        if (previous && previous.name === stop.name && sameStopSpot(previous, stop)) continue;
        path.push(stop);
      }
    }
    if (path.length < 2) return false;
    // 路径必须是直达线路站序的连续子序列（直达线路上多出的站允许被跳过）。
    let cursor = 0;
    for (const stop of path) {
      let found = -1;
      for (let position = cursor; position < directRouteRecord.stops.length; position += 1) {
        const candidateStop = directRouteRecord.stops[position];
        if (candidateStop.name !== stop.name) continue;
        if (!sameStopSpot(candidateStop, stop)) continue;
        found = position;
        break;
      }
      if (found < 0) return false;
      cursor = found + 1;
    }
    return true;
  }

  // 收集所有可以作为“直达”的单段线路。
  function directRouteKeys(list) {
    const keys = new Set();
    list.forEach(item => {
      if (item.legs.length !== 1) return;
      keys.add(item.legs[0].routeKey);
    });
    return keys;
  }

  // 从代价最优的一条开始逐条筛选，被已入选方案压住的直接丢掉。
  // 单向比较（只跟已入选的比）保证不会出现“两条互相淘汰、一条不剩”。
  // 例外：同一条走廊上的另一部车不当成冗余删掉，交给走廊归组合并成一条 + 可切换线路。
  function dropRedundant(index, list) {
    if (list.length < 2) return list;
    const directKeys = directRouteKeys(list);
    // 先清掉“把直达拆成几段换乘”的方案：只要有一条直达能覆盖它，就没必要换车。
    const withoutSplits = list.filter(candidate =>
      candidate.legs.length < 2 || ![...directKeys].some(key => isSplitOfDirect(candidate, key, index)));
    if (!withoutSplits.length) return list;
    const ordered = withoutSplits.slice().sort((left, right) =>
      left.cost - right.cost || itinerarySignature(left).localeCompare(itinerarySignature(right)));
    const kept = [];
    ordered.forEach(candidate => {
      const beaters = kept.filter(other => isBeatenBy(candidate, other));
      if (!beaters.length) { kept.push(candidate); return; }
      // 同走廊的另一部车：留着，归组时会合并成同一条方案并提供线路切换。
      // 但如果被一条不同走廊的方案压住，那整组都是冗余，照样丢掉。
      if (beaters.every(other => sameItineraryCorridor(index, other, candidate))) kept.push(candidate);
    });
    return kept;
  }

  // 排序同时照顾“里程更短”和“站数更少”：两个口径的冠军一定排在最前，
  // 其余方案按归一化后的混合代价排列。
  function rankItineraries(index, candidates, rankBy, limit) {
    const unique = new Map();
    candidates.forEach(item => {
      const key = itinerarySignature(item);
      const existing = unique.get(key);
      if (!existing || item.cost < existing.cost) unique.set(key, item);
    });
    // 先做冗余筛选（候选可能有上万个），再把同一条走廊上的多部车归并成一条方案，
    // 否则第二条车会在冗余筛选里被当成“重复方案”删掉。
    const list = mergeCorridorVariants(index, dropRedundant(index, [...unique.values()]));
    if (!list.length) return [];
    const meters = range(list, item => item.effectiveMeters);
    const stops = range(list, item => item.stopCount);
    const normalize = (value, span) => (span.max > span.min ? (value - span.min) / (span.max - span.min) : 0);
    const byMeters = (a, b) => a.effectiveMeters - b.effectiveMeters || a.stopCount - b.stopCount || a.cost - b.cost;
    const byStops = (a, b) => a.stopCount - b.stopCount || a.effectiveMeters - b.effectiveMeters || a.cost - b.cost;
    const comparators = {
      distance: byMeters,
      stops: byStops,
      fare: (a, b) => (a.totalFare == null ? 1e9 : a.totalFare) - (b.totalFare == null ? 1e9 : b.totalFare) || a.cost - b.cost,
      smart: (a, b) =>
        normalize(a.effectiveMeters, meters) + normalize(a.stopCount, stops) -
        (normalize(b.effectiveMeters, meters) + normalize(b.stopCount, stops)) || a.cost - b.cost
    };
    const championMeters = bestOf(list, byMeters);
    const championStops = bestOf(list, byStops);
    // 两个口径的冠军一定出现在结果最前面，用户选择的口径决定谁排第一。
    const pinned = rankBy === 'stops' ? [championStops] : [championMeters];
    const runnerUp = rankBy === 'stops' ? championMeters : championStops;
    if (!pinned.includes(runnerUp)) pinned.push(runnerUp);
    const pinnedKeys = new Set(pinned.map(itinerarySignature));
    const rest = list.slice().sort(comparators[rankBy] || comparators.smart)
      .filter(item => !pinnedKeys.has(itinerarySignature(item)));
    const result = pinned.concat(rest).slice(0, limit).map(item => Object.assign(item, {
      shortest: item === championMeters,
      fewestStops: item === championStops
    }));
    // 每段挂上“还可以换哪条车”，供前端渲染下拉列表。
    return attachAlternatives(index, result);
  }

  function findItineraries(index, originGroupId, destinationGroupId, options) {
    const config = Object.assign({
      // 最多换乘次数；Infinity 表示不限（内部按 MAX_LEGS_WHEN_UNLIMITED 段封顶）。
      maxTransfers: Infinity,
      // 换乘步行上限（米）：两个不同站点直线距离在此范围内即可视为可换乘。
      walkMeters: DEFAULT_TRANSFER_WALK_METERS,
      limit: 20,
      rankBy: 'smart',
      // true 时关闭代价上界，只为测试/穷举用，会明显变慢。
      exhaustive: false,
      // 单次查询时间预算（毫秒），超时就用已找到的方案。
      timeBudgetMs: MAX_SEARCH_MS,
      // 代价上界倍数，1 表示只接受不比当前最优差的方案，越大越接近穷举。
      costBoundFactor: COST_BOUND_FACTOR
    }, options || {});
    if (!index || !originGroupId || !destinationGroupId || originGroupId === destinationGroupId) return [];
    const walkLimit = Math.max(0, Number(config.walkMeters) || 0);
    const nearby = neighbourTable(index, walkLimit);
    const requestedTransfers = Number(config.maxTransfers);
    const maxLegs = Number.isFinite(requestedTransfers)
      ? Math.max(1, Math.min(MAX_LEGS_WHEN_UNLIMITED, requestedTransfers + 1))
      : MAX_LEGS_WHEN_UNLIMITED;
    const deadline = Date.now() + (Number(config.timeBudgetMs) || MAX_SEARCH_MS);
    const destinationCentre = index.groupPositions.get(destinationGroupId)?.center || null;
    const destinationWalk = new Map(nearby.around(destinationGroupId).map(item => [item.groupId, item.meters]));
    const candidates = [];
    // 已有完整方案后，用它的代价给搜索设上界：优先级是剩余代价的下界，
    // 明显超界的前缀不再展开，否则不限换乘时规模会失控。
    let bestCandidateCost = Infinity;
    const costBound = () => (config.exhaustive ? Infinity : bestCandidateCost * config.costBoundFactor);
    const targetCache = new Map();

    // 只保留“值得在此下车”的站序（能继续换乘，或已在终点步行范围内）。
    function usefulTargets(record) {
      const cached = targetCache.get(record.key);
      if (cached) return cached;
      const list = [];
      record.stops.forEach((stop, stopIndex) => {
        if (nearby.transferable.has(stop.groupId) || destinationWalk.has(stop.groupId)) list.push(stopIndex);
      });
      targetCache.set(record.key, list);
      return list;
    }

    function priorityOf(groupId, cost) {
      const center = index.groupPositions.get(groupId)?.center;
      return center && destinationCentre ? cost + metersBetween(center, destinationCentre) : cost;
    }

    // 逐层展开：状态是“到某个大站为止”的行程前缀，按代价只保留少量前缀。
    let frontier = [{
      groupId: originGroupId,
      legs: [],
      walks: [],
      cost: 0,
      priority: priorityOf(originGroupId, 0),
      lastAlight: null,
      visited: new Set([originGroupId])
    }];
    let stopSearch = false;
    for (let depth = 1; depth <= maxLegs && frontier.length && !stopSearch; depth += 1) {
      if (depth > 1 && Date.now() > deadline) break;
      const nextByGroup = new Map();
      const canTransferOn = depth < maxLegs;
      let expanded = 0;
      for (const state of frontier) {
        if (state.priority > costBound()) continue;
        if (((expanded += 1) & 31) === 0 && Date.now() > deadline) { stopSearch = true; break; }
        for (const board of nearby.around(state.groupId)) {
          const entries = index.stopsByGroup.get(board.groupId);
          if (!entries) continue;
          for (const entry of entries) {
            const record = index.routes.get(entry.routeKey);
            if (!record) continue;
            const lastLeg = state.legs[state.legs.length - 1];
            // 同一条线路继续坐到底即可，不需要重复上车。
            if (lastLeg && lastLeg.routeKey === record.key) continue;
            const boardStop = record.stops[entry.stopIndex];
            // 1 元区间决定这一段最远能坐到第几站；没有标注的上车站不可上车。
            const annotated = record.model.kind === 'annotated';
            const maxTarget = annotated
              ? record.model.boundaries.get(entry.stopIndex)
              : record.stops.length - 1;
            if (annotated && maxTarget == null) continue;
            // 换乘后的第一段一定有步行记录（同站换乘为 0 米），前端据此对齐步骤顺序。
            // 对向站台分列马路两侧时，这段过街距离必须计入，否则换乘看起来比实际轻松。
            const previousLeg = state.legs[state.legs.length - 1];
            const boardBearing = stopBearing(record, entry.stopIndex);
            let transferMeters = board.meters;
            let oppositeTransfer = false;
            if (previousLeg) {
              oppositeTransfer = isOppositeBearing(previousLeg.toBearing, boardBearing);
              if (oppositeTransfer) {
                const from = previousLeg.toCoordinate;
                const to = boardStop.coordinate;
                if (from && to) transferMeters = Math.max(transferMeters, metersBetween(from, to));
              }
            }
            const boardWalk = state.legs.length
              ? {
                kind: 'transfer',
                meters: transferMeters,
                sameStation: transferMeters === 0,
                opposite: oppositeTransfer,
                fromName: state.lastAlight ? state.lastAlight.name : null,
                toName: boardStop.name,
                fromCoordinate: state.lastAlight ? state.lastAlight.coordinate : null,
                toCoordinate: boardStop.coordinate
              }
              : board.meters > 0 ? {
                kind: 'origin',
                meters: board.meters,
                fromName: null,
                toName: boardStop.name,
                fromCoordinate: null,
                toCoordinate: boardStop.coordinate
              } : null;
            const walks = boardWalk ? state.walks.concat(boardWalk) : state.walks;
            // 换乘步行（含过街距离）超过上限时，这条上车方式不可行。
            if (boardWalk && boardWalk.meters > walkLimit) continue;
            const walkCost = boardWalk ? boardWalk.meters * WALK_PENALTY : 0;
            for (const target of usefulTargets(record)) {
              if (target <= entry.stopIndex) continue;
              if (target > maxTarget) break;
              const arrival = record.stops[target];
              if (state.visited.has(arrival.groupId)) continue;
              const endWalk = destinationWalk.get(arrival.groupId);
              const transferable = canTransferOn && nearby.transferable.has(arrival.groupId);
              if (endWalk == null && !transferable) continue;
              const leg = describeLeg(record, entry.stopIndex, target);
              // 换乘一次要额外付出的代价也计入前缀代价，保证“直达优先”在剪枝阶段就成立。
              const transferPenalty = state.legs.length ? TRANSFER_PENALTY_METERS : 0;
              const prefixCost = state.cost + walkCost + leg.rideMeters + leg.stopCount * STOP_METERS + transferPenalty;
              if (endWalk != null) {
                const arrivalWalks = endWalk > 0 ? walks.concat({
                  kind: 'destination',
                  meters: endWalk,
                  fromName: arrival.name,
                  toName: null,
                  fromCoordinate: arrival.coordinate,
                  toCoordinate: destinationCentre
                }) : walks;
                const itinerary = makeItinerary(state.legs.concat(leg), arrivalWalks);
                candidates.push(itinerary);
                if (itinerary.cost < bestCandidateCost) bestCandidateCost = itinerary.cost;
                if (candidates.length >= MAX_CANDIDATES) { stopSearch = true; break; }
              }
              if (!transferable || prefixCost > costBound()) continue;
              const prefix = {
                groupId: arrival.groupId,
                legs: state.legs.concat(leg),
                walks,
                cost: prefixCost,
                priority: priorityOf(arrival.groupId, prefixCost),
                lastAlight: { name: arrival.name, coordinate: arrival.coordinate },
                visited: new Set(state.visited).add(arrival.groupId)
              };
              const list = nextByGroup.get(prefix.groupId);
              if (!list) {
                nextByGroup.set(prefix.groupId, [prefix]);
              } else if (list.length < PREFIXES_PER_GROUP) {
                list.push(prefix);
              } else if (prefix.cost < list[1].cost) {
                list[1] = prefix;
              }
            }
            if (stopSearch) break;
          }
          if (stopSearch) break;
        }
        if (stopSearch) break;
      }
      const flat = [];
      nextByGroup.forEach(list => list.forEach(prefix => flat.push(prefix)));
      flat.sort((left, right) => left.priority - right.priority);
      frontier = flat.slice(0, MAX_PREFIXES_PER_DEPTH);
    }
    return rankItineraries(index, candidates, config.rankBy, config.limit);
  }

  return {
    buildIndex,
    findItineraries,
    // 把方案里的某一段换成同走廊的另一条车（前端下拉列表用）。
    swapLegAlternative,
    routeKeyOf,
    cumulativeStopMeters,
    DEFAULT_TRANSFER_WALK_METERS,
    TRANSFER_DISCOUNT_YUAN,
    UNLIMITED_TRANSFER_CAP: MAX_LEGS_WHEN_UNLIMITED - 1
  };
});
