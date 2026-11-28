/**
 * 线路区间取点：把「站点序列里的一段」映射回 polyline 上。
 *
 * 为什么需要它：
 * app.js 的 pointsForStopRange 用「站点 → 折线最近顶点」加「索引单调不减」来截取区间。
 * 全图渲染用的概览走向是 25 米容差抽稀后的结果，长线路平均点距可达数百米，
 * 最近顶点经常落在几百米外的拐点上，而且可能位于行进方向的反侧，
 * 于是画出来的线会先朝反方向拐一下再折回来（例如申川专线海宁路浙江北路→上海火车站、
 * 沪嘉专线恒丰路天目西路→成都北路南京西路）。
 *
 * 这里的做法：
 *   1. 把站点投影到折线的**线段**上，用沿折线的弧长定位，而不是顶点序号；
 *   2. 自动判断折线方向与站点顺序是否相反，相反则临时翻转（不改动原数组）；
 *   3. 站点投影距离过大或弧长无法单调推进时返回 null，由调用方回退到站序直连。
 *
 * 输出约定与 app.js 一致：[起点站坐标, ...折线点, 终点站坐标]，坐标均为 [lat, lng]。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.RouteGeometry = api;
}(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const METERS_PER_DEGREE = 111320;
  // 站点到折线的投影距离超过这个值，认为匹配不可信，交给调用方回退。
  const MAX_MATCH_METERS = 260;
  // 判断走向是否需要翻转的最小差距，避免环线/首末站重合时来回抖动。
  const ORIENT_MARGIN_METERS = 60;

  function isCoordinate(stop) {
    return Boolean(stop) &&
      Number.isFinite(stop.latitude) &&
      Number.isFinite(stop.longitude);
  }

  function metersBetween(first, second) {
    if (!isCoordinate(first) || !isCoordinate(second)) return Infinity;
    const latitude = ((first.latitude + second.latitude) / 2) * Math.PI / 180;
    const dy = (first.latitude - second.latitude) * METERS_PER_DEGREE;
    const dx = (first.longitude - second.longitude) * METERS_PER_DEGREE * Math.cos(latitude);
    return Math.hypot(dx, dy);
  }

  /** "lng,lat;lng,lat;..." → [[lat, lng], ...]；点数不足或格式异常返回 null。 */
  function parsePolyline(text) {
    if (typeof text !== 'string' || !text.trim()) return null;
    const points = [];
    const length = text.length;
    let start = 0;
    while (start < length) {
      let end = text.indexOf(';', start);
      if (end === -1) end = length;
      const comma = text.indexOf(',', start);
      if (comma > start && comma < end) {
        const longitude = Number(text.slice(start, comma));
        const latitude = Number(text.slice(comma + 1, end));
        if (Number.isFinite(latitude) && Number.isFinite(longitude)) points.push([latitude, longitude]);
      }
      start = end + 1;
    }
    return points.length > 1 ? points : null;
  }

  function toPlainPoints(points) {
    if (!Array.isArray(points) || points.length < 2) return null;
    const result = [];
    for (let index = 0; index < points.length; index += 1) {
      const point = points[index];
      if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) continue;
      result.push([point[0], point[1]]);
    }
    return result.length > 1 ? result : null;
  }

  /** 站点离折线哪一端更近，就认为折线是从哪一端开始的。 */
  function orientPoints(points, stops) {
    if (!Array.isArray(stops) || !stops.length) return points;
    let first = null;
    let last = null;
    for (let index = 0; index < stops.length; index += 1) {
      if (isCoordinate(stops[index])) { first = stops[index]; break; }
    }
    for (let index = stops.length - 1; index >= 0; index -= 1) {
      if (isCoordinate(stops[index])) { last = stops[index]; break; }
    }
    if (!first || !last) return points;
    const head = { latitude: points[0][0], longitude: points[0][1] };
    const tail = { latitude: points[points.length - 1][0], longitude: points[points.length - 1][1] };
    const forward = metersBetween(first, head) + metersBetween(last, tail);
    const backward = metersBetween(first, tail) + metersBetween(last, head);
    if (!Number.isFinite(forward) || !Number.isFinite(backward)) return points;
    return backward + ORIENT_MARGIN_METERS < forward ? points.slice().reverse() : points;
  }

  /** 每点累计里程（米），数组长度与 points 相同。 */
  function cumulativeMeters(points, longitudeScale) {
    const cumulative = new Float64Array(points.length);
    for (let index = 1; index < points.length; index += 1) {
      const dy = points[index][0] - points[index - 1][0];
      const dx = (points[index][1] - points[index - 1][1]) * longitudeScale;
      cumulative[index] = cumulative[index - 1] + Math.hypot(dx, dy) * METERS_PER_DEGREE;
    }
    return cumulative;
  }

  /** 把站点投影到第 index 段上，返回投影参数 t、距离平方与投影点坐标。 */
  function projectOnSegment(stop, points, index, longitudeScale) {
    const startLat = points[index][0];
    const startLng = points[index][1] * longitudeScale;
    const endLat = points[index + 1][0];
    const endLng = points[index + 1][1] * longitudeScale;
    const stopLat = stop.latitude;
    const stopLng = stop.longitude * longitudeScale;
    const deltaLat = endLat - startLat;
    const deltaLng = endLng - startLng;
    const lengthSquared = deltaLat * deltaLat + deltaLng * deltaLng;
    let t = 0;
    if (lengthSquared > 0) {
      t = ((stopLat - startLat) * deltaLat + (stopLng - startLng) * deltaLng) / lengthSquared;
      t = Math.max(0, Math.min(1, t));
    }
    const projectedLat = startLat + deltaLat * t;
    const projectedLng = startLng + deltaLng * t;
    const dLat = stopLat - projectedLat;
    const dLng = stopLng - projectedLng;
    return {
      t,
      d2: dLat * dLat + dLng * dLng,
      point: [projectedLat, projectedLng / (longitudeScale || 1)]
    };
  }

  /**
   * 在折线上找站点的最佳投影位置，且弧长不得小于 minAlong。
   * 从 fromSegment 开始向后扫，因此天然满足「沿线路向前」的约束。
   */
  function matchStop(points, cumulative, stop, fromSegment, minAlong, longitudeScale) {
    let best = null;
    const start = Math.max(0, Math.min(fromSegment, points.length - 2));
    for (let index = start; index < points.length - 1; index += 1) {
      const projection = projectOnSegment(stop, points, index, longitudeScale);
      const along = cumulative[index] + projection.t * (cumulative[index + 1] - cumulative[index]);
      if (along < minAlong - 0.01) continue;
      if (!best || projection.d2 < best.d2) {
        best = {
          segment: index,
          t: projection.t,
          d2: projection.d2,
          along,
          point: projection.point,
          distance: Math.sqrt(projection.d2) * METERS_PER_DEGREE
        };
      }
    }
    return best;
  }

  function dedupe(points) {
    const result = [];
    for (let index = 0; index < points.length; index += 1) {
      const point = points[index];
      if (!point || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) continue;
      const previous = result[result.length - 1];
      if (previous && Math.abs(previous[0] - point[0]) < 1e-6 && Math.abs(previous[1] - point[1]) < 1e-6) continue;
      result.push(point);
    }
    return result;
  }

  /**
   * 取 stops[fromIndex..toIndex] 在折线上的实际走向。
   * 返回 null 表示无法可靠匹配（无坐标、折线太短、站点离折线过远、方向反了），
   * 调用方应回退到站点按序直连，而不是用一段可能反向的折线。
   */
  function rangePoints(rawPoints, stops, fromIndex, toIndex) {
    const points = toPlainPoints(rawPoints);
    if (!points) return null;
    if (!Array.isArray(stops) || !stops.length) return null;
    if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex)) return null;
    if (fromIndex < 0 || toIndex <= fromIndex || toIndex >= stops.length) return null;
    const from = stops[fromIndex];
    const to = stops[toIndex];
    if (!isCoordinate(from) || !isCoordinate(to)) return null;

    const ordered = orientPoints(points, stops);
    const longitudeScale = Math.cos(((from.latitude + to.latitude) / 2) * Math.PI / 180);
    if (!(Math.abs(longitudeScale) > 1e-6)) return null;
    const cumulative = cumulativeMeters(ordered, longitudeScale);

    const start = matchStop(ordered, cumulative, from, 0, -Infinity, longitudeScale);
    if (!start || start.distance > MAX_MATCH_METERS) return null;
    const end = matchStop(ordered, cumulative, to, start.segment, start.along, longitudeScale);
    if (!end || end.distance > MAX_MATCH_METERS) return null;
    if (!(end.along > start.along + 0.5)) return null;

    const result = [[from.latitude, from.longitude]];
    for (let index = start.segment + 1; index <= end.segment; index += 1) result.push(ordered[index]);
    result.push(end.point);
    result.push([to.latitude, to.longitude]);
    return dedupe(result);
  }

  /** 区间沿折线的长度（米），用于校验匹配是否绕远。 */
  function rangeMeters(rawPoints, stops, fromIndex, toIndex) {
    const segment = rangePoints(rawPoints, stops, fromIndex, toIndex);
    if (!segment || segment.length < 2) return null;
    let total = 0;
    for (let index = 1; index < segment.length; index += 1) {
      total += metersBetween(
        { latitude: segment[index - 1][0], longitude: segment[index - 1][1] },
        { latitude: segment[index][0], longitude: segment[index][1] }
      );
    }
    return total;
  }

  /**
   * 线路在全览图上应该画出的站点索引区间（闭区间，0 基）。
   *
   * 1 元起步线路只画人工标注过的 1 元可乘区间（fare_intervals 的 visible_runs），
   * 未标注的方向及非 1 元起步线路仍整条显示。app.js 的详情绘制与 map-plus.js 的
   * 全览聚合渲染共用这一口径，避免聚合渲染把非 1 元区间又整条画出来。
   */
  function visibleRanges(fareType, entry, stopCount) {
    if (!Number.isInteger(stopCount) || stopCount <= 0) return [];
    if (fareType !== 'starts_at_one' || !entry || !Array.isArray(entry.visible_runs)) {
      return [[0, stopCount - 1]];
    }
    const last = stopCount - 1;
    const ranges = [];
    entry.visible_runs.forEach(run => {
      if (!run) return;
      const from = Number(run.from_sequence) - 1;
      const to = Number(run.to_sequence) - 1;
      if (!Number.isInteger(from) || !Number.isInteger(to)) return;
      if (from < 0 || to > last || to <= from) return;
      ranges.push([from, to]);
    });
    return ranges;
  }

  return {
    MAX_MATCH_METERS,
    parsePolyline,
    orientPoints,
    rangePoints,
    rangeMeters,
    visibleRanges,
    metersBetween
  };
}));
