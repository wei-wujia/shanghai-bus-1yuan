/* 1 元可达范围计算：给定一个站点，算出「本站出发、各线路方向、不换乘」能用 1 元坐到的范围。
 *
 * 纯计算，不依赖 DOM/Leaflet，浏览器与 Node 共用（UMD 写法与 transit-search.js 一致）。
 *
 * 输入是「已经判定好 1 元区间的方向」列表，判定口径必须与 app.js 的 reachableInterval、
 * transit-planner.js 的 buildFareModel 保持一致，本模块只做汇总与几何统计：
 *   - fixed_zero            0 元线路，全程免费，落在「1 元以内」；
 *   - fixed_one             固定 1 元，任意区间都是 1 元，因此从本站一直到该方向终点；
 *   - starts_at_one         分段计价，只有 fareIntervals 里标注了「本站 1 元最远到站」
 *                           的方向才算得出范围，未标注的无法确认，计入 unknown。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.YuanReach = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const EARTH_RADIUS_METERS = 6371000;
  // 与本站这个距离内的站点视为「本站本身」（大站合并后各线路站名/坐标略有差异），
  // 统计可达站点时不重复计入，也不重复画点。
  const ORIGIN_RADIUS_METERS = 50;

  function metersBetween(first, second) {
    if (!first || !second) return 0;
    const radians = Math.PI / 180;
    const deltaLatitude = (second[0] - first[0]) * radians;
    const deltaLongitude = (second[1] - first[1]) * radians;
    const value = Math.sin(deltaLatitude / 2) ** 2 + Math.cos(first[0] * radians) *
      Math.cos(second[0] * radians) * Math.sin(deltaLongitude / 2) ** 2;
    return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(value)));
  }

  function hasCoordinate(stop) {
    return Boolean(stop) && Number.isFinite(stop.latitude) && Number.isFinite(stop.longitude);
  }

  function coordinateOf(stop) {
    return hasCoordinate(stop) ? [stop.latitude, stop.longitude] : null;
  }

  function stopIdOf(stop) {
    if (!stop) return '';
    if (stop.id) return String(stop.id);
    const coordinate = coordinateOf(stop);
    return `${stop.name || ''}|${coordinate ? `${coordinate[1].toFixed(5)},${coordinate[0].toFixed(5)}` : ''}`;
  }

  function fareKindOf(entry) {
    if (entry.fareType === 'fixed_zero') return 'free';
    if (entry.fareType === 'fixed_one') return 'whole';
    return 'annotated';
  }

  /**
   * @param {Array} entries 每个方向一项：
   *   { key, lineName, direction, fareType, originIndex, farthestIndex,
   *     stops: [{ name, latitude, longitude, sequence, id? }] }
   *   farthestIndex 为 null 表示该方向全程都在 1 元以内（0 元或固定 1 元）。
   * @param {Object} options { origin: { name, coordinate }, originRadiusMeters }
   * @returns 汇总结果，供地图绘制与面板列表直接使用。
   */
  function computeReach(entries, options) {
    const config = options || {};
    const origin = config.origin || {};
    const originCoordinate = Array.isArray(origin.coordinate) ? origin.coordinate : null;
    const radius = Number.isFinite(config.originRadiusMeters)
      ? config.originRadiusMeters : ORIGIN_RADIUS_METERS;

    const directions = [];
    const stops = new Map();
    const lines = new Set();
    let unknown = 0;

    (entries || []).forEach(entry => {
      if (!entry || !Array.isArray(entry.stops) || !entry.stops.length) { unknown += 1; return; }
      const originIndex = Number(entry.originIndex);
      if (!Number.isInteger(originIndex) || originIndex < 0 || originIndex >= entry.stops.length) {
        unknown += 1;
        return;
      }
      const lastIndex = entry.stops.length - 1;
      const farthestIndex = entry.farthestIndex == null
        ? lastIndex : Math.min(Number(entry.farthestIndex), lastIndex);
      // 区间必须向前延伸至少一站，否则「从本站出发 1 元可达」没有意义。
      if (!Number.isInteger(farthestIndex) || farthestIndex <= originIndex) { unknown += 1; return; }

      const reachStops = [];
      let meters = 0;
      for (let index = originIndex; index <= farthestIndex; index += 1) {
        const stop = entry.stops[index];
        if (!stop) continue;
        const coordinate = coordinateOf(stop);
        if (index > originIndex) {
          const previous = coordinateOf(entry.stops[index - 1]);
          meters += metersBetween(previous, coordinate);
        }
        reachStops.push({
          name: stop.name || '',
          sequence: Number.isFinite(stop.sequence) ? stop.sequence : index + 1,
          coordinate,
          id: stopIdOf(stop)
        });
      }
      if (!reachStops.length) { unknown += 1; return; }

      const farthestStop = reachStops[reachStops.length - 1];
      directions.push({
        key: String(entry.key || `${entry.lineName}|${entry.direction}`),
        lineName: entry.lineName || '',
        direction: entry.direction || '',
        fareType: entry.fareType || '',
        kind: fareKindOf(entry),
        fromIndex: originIndex,
        toIndex: farthestIndex,
        stopCount: farthestIndex - originIndex,
        meters: Math.round(meters),
        fare: entry.fareType === 'fixed_zero' ? 0 : 1,
        originName: entry.stops[originIndex] ? entry.stops[originIndex].name || '' : '',
        farthest: {
          name: farthestStop.name,
          sequence: farthestStop.sequence,
          coordinate: farthestStop.coordinate
        },
        stops: reachStops
      });
      lines.add(entry.lineName || '');

      reachStops.forEach(stop => {
        if (!stop.coordinate) return;
        // 本站自身不算「可达」，否则每个方向都会把本站重复列一次。
        if (originCoordinate && metersBetween(originCoordinate, stop.coordinate) <= radius) return;
        const existing = stops.get(stop.id);
        if (existing) {
          if (entry.lineName && !existing.lines.includes(entry.lineName)) existing.lines.push(entry.lineName);
          return;
        }
        stops.set(stop.id, {
          id: stop.id,
          name: stop.name,
          coordinate: stop.coordinate,
          lines: entry.lineName ? [entry.lineName] : []
        });
      });
    });

    directions.sort((left, right) => right.meters - left.meters ||
      left.lineName.localeCompare(right.lineName, 'zh-CN'));

    const stopList = [...stops.values()];
    let bounds = null;
    const extend = coordinate => {
      if (!coordinate) return;
      if (!bounds) { bounds = [[coordinate[0], coordinate[1]], [coordinate[0], coordinate[1]]]; return; }
      bounds[0][0] = Math.min(bounds[0][0], coordinate[0]);
      bounds[0][1] = Math.min(bounds[0][1], coordinate[1]);
      bounds[1][0] = Math.max(bounds[1][0], coordinate[0]);
      bounds[1][1] = Math.max(bounds[1][1], coordinate[1]);
    };
    extend(originCoordinate);
    stopList.forEach(stop => extend(stop.coordinate));

    const farthest = directions.reduce(
      (best, item) => (best == null || item.meters > best.meters ? item : best), null);

    return {
      directions,
      stops: stopList,
      unknown,
      bounds,
      totals: {
        directions: directions.length,
        lines: lines.size,
        stops: stopList.length,
        maxMeters: farthest ? farthest.meters : 0,
        farthest: farthest ? {
          lineName: farthest.lineName,
          direction: farthest.direction,
          name: farthest.farthest.name,
          meters: farthest.meters
        } : null,
        freeDirections: directions.filter(item => item.kind === 'free').length
      }
    };
  }

  function formatKilometers(meters) {
    const value = Number(meters) || 0;
    if (value < 1000) return `${Math.round(value)} 米`;
    return `${(value / 1000).toFixed(value >= 10000 ? 0 : 1)} 公里`;
  }

  return {
    computeReach,
    formatKilometers,
    metersBetween,
    stopIdOf,
    ORIGIN_RADIUS_METERS
  };
});
