/* 线路数据解压：把 map/index.json 的紧凑结构还原成原有线路对象。
 *
 * 地图页原有代码（app.js、transit-planner.js、fare-editor.js）都按
 * `eligible_routes.json` 的字段读取线路，本模块负责在两者之间做无损还原：
 * 站点名、amap 站点 id 用字典共享，站点坐标以数组形式存放，省掉约 8 倍体积。
 * 纯函数、不依赖 DOM，可在浏览器与 Node 中复用（Node 中用于数据一致性测试）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MapDataCodec = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const FORMAT = 'shanghai-bus-map-index@1';

  function text(value) {
    return value == null ? '' : String(value);
  }

  function coordinate(value) {
    if (value === null || value === undefined) return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function directionEnds(direction, stops) {
    const separator = direction.indexOf('--');
    if (separator > 0) {
      return { start: direction.slice(0, separator), end: direction.slice(separator + 2) };
    }
    return {
      start: stops.length ? text(stops[0].name) : '',
      end: stops.length ? text(stops[stops.length - 1].name) : ''
    };
  }

  /**
   * 把紧凑索引还原成线路数组。
   * 传入 polyline 为空字符串：线路走向由 geometry 接口单独按需提供，
   * 在这之前调用方按站点顺序连线，行为与原来缺少 polyline 时一致。
   */
  function decodeIndex(payload) {
    if (!payload || !Array.isArray(payload.routes)) {
      throw new Error('线路索引格式不正确');
    }
    const lineNames = payload.lines || [];
    const stopNames = payload.stop_names || [];
    const stopIds = payload.stop_ids || [];

    const routes = payload.routes.map(compact => {
      const stops = (compact.s || []).map(entry => ({
        sequence: entry[3],
        name: text(stopNames[entry[0]]),
        amap_stop_id: text(stopIds[entry[4]]),
        longitude: coordinate(entry[1]),
        latitude: coordinate(entry[2])
      }));
      const sourceLineName = text(lineNames[compact.l]);
      const direction = text(compact.d);
      const ends = directionEnds(direction, stops);
      return {
        source_line_name: sourceLineName,
        amap_line_name: direction ? `${sourceLineName}(${direction})` : sourceLineName,
        amap_line_id: text(compact.i),
        direction,
        start_stop: ends.start,
        end_stop: ends.end,
        basic_price: compact.b,
        total_price: compact.t,
        original_basic_price: null,
        original_total_price: null,
        fare_type: text(compact.f),
        price_note: '',
        coordinate_system: 'GCJ-02',
        source: '',
        polyline: '',
        stops
      };
    });

    return {
      format: payload.format || FORMAT,
      routes,
      lines: lineNames.map(text),
      initials: payload.initials || {},
      bounds: Array.isArray(payload.bounds) ? payload.bounds : null,
      source: payload.source || {},
      generatedAt: payload.generated_at || ''
    };
  }

  /** 线路唯一键，与 app.js / transit-planner.js 中的 routeKey 保持一致。 */
  function routeKey(route) {
    return `${text(route && route.source_line_name)}|${text(route && route.amap_line_id)}`;
  }

  /** 概览走向：{ "线路|id": "lng,lat;lng,lat" }。 */
  function decodeOverviewGeometry(payload) {
    if (!payload || typeof payload.geometry !== 'object' || !payload.geometry) return {};
    const geometry = {};
    Object.keys(payload.geometry).forEach(key => {
      const value = payload.geometry[key];
      if (typeof value === 'string' && value.length > 3) geometry[key] = value;
    });
    return geometry;
  }

  /** 单线路明细走向：{ line, geometry: { key: polyline } }。 */
  function decodeLineGeometry(payload) {
    if (!payload || typeof payload.geometry !== 'object' || !payload.geometry) {
      return { line: text(payload && payload.line), geometry: {} };
    }
    return { line: text(payload.line), geometry: payload.geometry };
  }

  return { FORMAT, decodeIndex, decodeOverviewGeometry, decodeLineGeometry, routeKey };
});
