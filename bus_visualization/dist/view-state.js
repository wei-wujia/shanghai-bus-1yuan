/* 地图 URL 状态编解码：支持 ?line= / ?stop= / ?view= / ?mode=。
 *
 * 只做纯字符串处理，不碰 history / DOM，便于单测。页面侧用它把「当前线路、
 * 站点、地图视野」写进地址栏，并在刷新或前进/后退时还原。
 *
 * 约定：
 *   line=71路                       线路名
 *   dir=申昆路枢纽站--外滩           可选，线路方向（同一线路有多个方向时定位具体一条）
 *   stop=静安寺@31.22340,121.44550   站点名，@ 后为可选的精确坐标（同名大站多个位置时使用）
 *   view=31.22340,121.44550,14      地图中心纬度,经度,缩放级别
 *   mode=line|stop|trip             检索模式
 * 未知参数（如原有的 data=）会原样保留。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ViewState = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MANAGED_KEYS = ['line', 'dir', 'stop', 'view', 'mode'];
  const MODES = ['line', 'stop', 'trip'];
  const MAX_ZOOM = 20;

  function text(value) {
    return value == null ? '' : String(value).trim();
  }

  function parseCoordinate(value) {
    const parts = text(value).split(',');
    if (parts.length < 2) return null;
    const latitude = Number(parts[0]);
    const longitude = Number(parts[1]);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
    if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
    return [latitude, longitude];
  }

  function parseView(value) {
    const parts = text(value).split(',');
    if (parts.length < 3) return null;
    const center = parseCoordinate(`${parts[0]},${parts[1]}`);
    const zoom = Number(parts[2]);
    if (!center || !Number.isFinite(zoom)) return null;
    if (zoom < 0 || zoom > MAX_ZOOM) return null;
    return { center, zoom: Math.round(zoom * 100) / 100 };
  }

  function formatView(view) {
    if (!view || !Array.isArray(view.center) || view.center.length < 2) return '';
    const latitude = Number(view.center[0]);
    const longitude = Number(view.center[1]);
    const zoom = Number(view.zoom);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || !Number.isFinite(zoom)) return '';
    return `${latitude.toFixed(5)},${longitude.toFixed(5)},${Math.round(zoom * 100) / 100}`;
  }

  function decodeStop(value) {
    const raw = text(value);
    if (!raw) return null;
    const separator = raw.lastIndexOf('@');
    if (separator < 0) return { name: raw, coordinate: null };
    const name = raw.slice(0, separator).trim();
    const coordinate = parseCoordinate(raw.slice(separator + 1));
    if (!name) return null;
    return { name, coordinate };
  }

  function encodeStop(stop) {
    if (!stop) return '';
    const name = text(stop.name);
    if (!name) return '';
    const coordinate = Array.isArray(stop.coordinate) ? stop.coordinate : null;
    if (!coordinate || coordinate.length < 2) return name;
    const latitude = Number(coordinate[0]);
    const longitude = Number(coordinate[1]);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return name;
    return `${name}@${latitude.toFixed(5)},${longitude.toFixed(5)}`;
  }

  /** 解析 location.search（可带或不带前导 ?）。 */
  function parse(search) {
    const params = new URLSearchParams(text(search).replace(/^\?/, ''));
    const mode = text(params.get('mode'));
    return {
      line: text(params.get('line')),
      direction: text(params.get('dir')),
      stop: decodeStop(params.get('stop')),
      view: parseView(params.get('view')),
      mode: MODES.includes(mode) ? mode : '',
      dataVersion: text(params.get('data')),
      empty: !text(params.get('line')) && !text(params.get('stop')) && !parseView(params.get('view'))
    };
  }

  /**
   * 生成带前导 ? 的查询串；base 中的未知参数（含 data=）会保留。
   * 返回空字符串表示没有任何状态。
   */
  function format(state, base) {
    const params = new URLSearchParams(text(base).replace(/^\?/, ''));
    MANAGED_KEYS.forEach(key => params.delete(key));
    const source = state || {};
    if (text(source.line)) params.set('line', text(source.line));
    if (text(source.direction)) params.set('dir', text(source.direction));
    const stopValue = typeof source.stop === 'string' ? text(source.stop) : encodeStop(source.stop);
    if (stopValue) params.set('stop', stopValue);
    const viewValue = typeof source.view === 'string' ? text(source.view) : formatView(source.view);
    if (viewValue) params.set('view', viewValue);
    if (MODES.includes(text(source.mode))) params.set('mode', text(source.mode));
    const query = params.toString();
    return query ? `?${query}` : '';
  }

  /** 只比较我们管理的状态，用于判断是否需要 pushState。 */
  function signature(state) {
    const source = state || {};
    return [
      text(source.line),
      text(source.direction),
      typeof source.stop === 'string' ? text(source.stop) : encodeStop(source.stop),
      typeof source.view === 'string' ? text(source.view) : formatView(source.view),
      text(source.mode)
    ].join('|');
  }

  function same(left, right) {
    return signature(left) === signature(right);
  }

  /** 视野是否明显变化（经度/纬度 1e-5 度、缩放 0.01 级以内视为没动）。 */
  function sameView(left, right) {
    if (!left || !right) return left === right;
    const zoomGap = Math.abs((Number(left.zoom) || 0) - (Number(right.zoom) || 0));
    if (zoomGap > 0.01) return false;
    return Math.abs(left.center[0] - right.center[0]) < 1e-5 &&
      Math.abs(left.center[1] - right.center[1]) < 1e-5;
  }

  return {
    MANAGED_KEYS,
    MODES,
    parse,
    format,
    parseView,
    formatView,
    encodeStop,
    decodeStop,
    signature,
    same,
    sameView
  };
});
