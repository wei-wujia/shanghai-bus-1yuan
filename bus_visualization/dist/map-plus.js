/* 地图与检索增强：站点聚合、线路走向按需加载、检索增强、深链接/历史、移动端底部抽屉。
 *
 * 设计原则：不修改 app.js / transit-planner.js / styles.css 的任何既有代码，
 * 只在它们之后加载，通过「包装全局函数 + 读取全局 state」的方式叠加能力。
 * 任何一步失败都只影响对应的增强项，原页面逻辑继续可用。
 *
 * 依赖（均由 index.html 以普通 script 引入，挂到 window 上）：
 *   MapDataCodec     线路索引解压（map-data-codec.js）
 *   TransitSearch    检索内核（transit-search.js）
 *   ViewState        URL 状态编解码（view-state.js）
 *   YuanReach        站点 1 元可达范围计算（yuan-reach.js）
 *   RouteGeometry    区间取点：站点投影到折线（route-geometry.js）
 * 依赖 app.js 的全局对象：map、state、lineLayer、stopLayer、stopRenderer、
 * selectStop/selectRoute/selectLine/selectItinerary/selectNearbyStops/showAll/drawNetwork 等。
 */
/* global L, map, state, lineLayer, stopLayer, stopRenderer, lineRenderer, dataVersion,
   selectStop, selectRoute, selectLine, selectItinerary, showAll,
   setSearchMode, escapeHtml, colorForRoute, stopDisplayName, tripMatches, search,
   focusLayer, focusRenderer, routeEntriesAtStop, reachableInterval, pointsForStopRange */
(function () {
  'use strict';

  if (window.__mapPlusInstalled) return;
  if (typeof L === 'undefined' || typeof state === 'undefined' || typeof map === 'undefined') return;
  window.__mapPlusInstalled = true;

  const codec = window.MapDataCodec;
  const searchLib = window.TransitSearch;
  const urlLib = window.ViewState;
  const YuanReachLib = window.YuanReach;
  const routeGeoLib = window.RouteGeometry;
  const dataLayer = window.MapPlusData || {};

  // 站点一律直接画黄点：不做气泡聚合，也不按距离截断。
  // 使用 canvas renderer（stopRenderer），几千个 circleMarker 不会拖慢页面。
  const SHEET_STATES = ['peek', 'half', 'full'];
  const SHEET_PEEK_PIXELS = 210;
  const SHEET_HALF_RATIO = 0.56;
  const REACH_STOP_LIMIT = 1200;        // 单次 1 元高亮最多画多少可达站点
  const REACH_ACCENT = '#008b83';       // 与 styles.css 的 --teal 一致

  // 模块加载时的地址快照：app.js 载入数据后会调用一次 showAll()，若此时改写地址，
  // 深链接里的 ?line=/?stop= 会在恢复之前被覆盖，所以先把原始查询串留存下来。
  const initialSearch = location.search;

  const mp = {
    ready: false,
    geometry: {
      overview: null, overviewPromise: null,
      full: null, fullPromise: null, fullLoaded: false,
      detail: new Map(), detailPromises: new Map(), parsed: new Map(),
      detailKeys: new Set(), precise: new Map(), redrawTimer: 0,
      bounds: null, loadedAt: 0
    },
    search: { index: null, groups: new Map(), stations: new Map(), flat: [], active: -1 },
    url: {
      applying: false, lastSignature: '', pinnedView: null,
      state: { line: '', direction: '', stop: null, view: '', mode: 'line' }
    },
    sheet: { state: 'peek', install: null, dragging: null, media: null },
    cluster: { timer: 0, rendered: 0 },
    reach: {
      layer: null, renderer: null, dimmed: null, stopsDimmed: null,
      active: false, stop: null, summary: null, items: []
    },
    status: { node: null, timer: 0 }
  };

  // ---------------------------------------------------------------- 基础工具

  function debounce(fn, wait) {
    let timer = 0;
    return function debounced(...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), wait);
    };
  }

  function routeKeyOf(route) {
    return `${route.source_line_name}|${route.amap_line_id}`;
  }

  function lineSlug(lineName) {
    // 与 tools/build_map_index.py 的 fnv1a64_slug 完全一致。
    let hash = 0xcbf29ce484222325n;
    const prime = 0x100000001b3n;
    const mask = 0xffffffffffffffffn;
    for (const byte of new TextEncoder().encode(lineName)) {
      hash ^= BigInt(byte);
      hash = (hash * prime) & mask;
    }
    return hash.toString(16).padStart(16, '0').slice(0, 12);
  }

  function dataVersionParam() {
    try {
      return typeof dataVersion === 'string' ? dataVersion : '';
    } catch (error) {
      return '';
    }
  }

  function versionQuery(path) {
    const version = dataVersionParam();
    return version ? `${path}?v=${encodeURIComponent(version)}` : path;
  }

  function stationDisplayName(stop) {
    if (!stop) return '';
    const aliases = Array.isArray(stop.aliases) ? stop.aliases.filter(Boolean) : [];
    return aliases.length ? aliases[0] : (stop.name || '');
  }

  function stopRef(stop) {
    if (!stop) return null;
    const name = stationDisplayName(stop);
    if (!name) return null;
    const coordinate = Number.isFinite(stop.latitude) && Number.isFinite(stop.longitude)
      ? [stop.latitude, stop.longitude] : null;
    return { name, coordinate };
  }

  function parsePolyline(value) {
    if (typeof value !== 'string' || value.length < 4) return null;
    // 全量原始精度一次要解析 24 万个点，避免 split 产生大量临时数组与字符串。
    const points = [];
    const length = value.length;
    let start = 0;
    while (start < length) {
      let end = value.indexOf(';', start);
      if (end === -1) end = length;
      const comma = value.indexOf(',', start);
      if (comma > start && comma < end) {
        const longitude = Number(value.slice(start, comma));
        const latitude = Number(value.slice(comma + 1, end));
        if (Number.isFinite(latitude) && Number.isFinite(longitude)) points.push([latitude, longitude]);
      }
      start = end + 1;
    }
    return points.length > 1 ? points : null;
  }

  function distanceMeters(latitude, longitude, otherLatitude, otherLongitude) {
    return L.latLng(latitude, longitude).distanceTo(L.latLng(otherLatitude, otherLongitude));
  }

  function setStatus(message, options) {
    const config = options || {};
    if (!mp.status.node) {
      const stage = document.querySelector('.map-stage');
      if (!stage) return;
      const node = document.createElement('div');
      node.className = 'mp-status';
      node.setAttribute('role', 'status');
      stage.appendChild(node);
      mp.status.node = node;
    }
    const node = mp.status.node;
    if (!message) { node.classList.remove('visible'); return; }
    node.textContent = message;
    node.classList.add('visible');
    clearTimeout(mp.status.timer);
    if (config.hideAfter) mp.status.timer = setTimeout(() => node.classList.remove('visible'), config.hideAfter);
  }

  function wrapGlobal(name, factory) {
    const original = window[name];
    if (typeof original !== 'function') {
      // app.js 全局被重命名/删除时增强层会整体失效，必须留痕而不是无声跳过。
      console.warn(`[map-plus] wrapGlobal 未找到全局函数 ${name}，相关增强未安装`);
      return false;
    }
    const wrapped = factory(original);
    if (typeof wrapped !== 'function') {
      console.warn(`[map-plus] wrapGlobal 的包装工厂未返回函数（${name}），相关增强未安装`);
      return false;
    }
    wrapped.__mapPlusWrapped = true;
    window[name] = wrapped;
    return true;
  }

  // ------------------------------------------------------- 线路走向按需加载

  function boundsCorners() {
    // 索引元数据由 map-data-bootstrap.js 在数据到达后写入，本模块加载时可能还没有，
    // 因此每次现取，而不是启动时快照一次。
    const meta = window.__mapIndexMeta;
    const bounds = (meta && meta.bounds) || mp.geometry.bounds;
    if (!Array.isArray(bounds) || bounds.length !== 2) return [];
    return [bounds[0], bounds[1]].map(pair => [Number(pair[0]), Number(pair[1])])
      .filter(([latitude, longitude]) => Number.isFinite(latitude) && Number.isFinite(longitude));
  }

  function useOverviewBounds() {
    const corners = boundsCorners();
    if (corners.length === 2) state.networkPoints = corners;
  }

  function coordsFor(route) {
    const key = routeKeyOf(route);
    if (mp.geometry.parsed.has(key)) return mp.geometry.parsed.get(key);
    // 概览走向到达之前先用站点顺序连线兜底，保证首屏能看到大致路网，
    // 走向数据加载完成后会整体替换。
    const points = parsePolyline(route.polyline) ||
      (route.stops || [])
        .filter(stop => Number.isFinite(stop.latitude) && Number.isFinite(stop.longitude))
        .map(stop => [stop.latitude, stop.longitude]);
    const usable = points && points.length > 1 ? points : null;
    mp.geometry.parsed.set(key, usable);
    return usable;
  }

  function loadOverviewGeometry() {
    if (mp.geometry.overviewPromise) return mp.geometry.overviewPromise;
    mp.geometry.overviewPromise = fetch(versionQuery('./data/map/geometry-overview.json'), { cache: 'no-cache' })
      .then(response => {
        if (!response.ok) throw new Error(`走向数据 HTTP ${response.status}`);
        return response.json();
      })
      .then(payload => {
        const geometry = codec ? codec.decodeOverviewGeometry(payload) : (payload.geometry || {});
        mp.geometry.overview = geometry;
        mp.geometry.loadedAt = Date.now();
        let applied = 0;
        state.routes.forEach(route => {
          const polyline = geometry[routeKeyOf(route)];
          if (!polyline || route.polyline) return;
          route.polyline = polyline;
          applied += 1;
        });
        mp.geometry.parsed.clear();
        mp.geometry.precise.clear();
        renderNetwork();
        setStatus(`路网走向已载入 · ${applied.toLocaleString('zh-CN')} 条线路`, { hideAfter: 2600 });
        // 概览只是让线网尽快出现轮廓；随后换成全量原始精度，避免放大后走向失真。
        loadFullGeometry();
        return geometry;
      })
      .catch(error => {
        setStatus(`走向数据加载失败，已按站点连线显示（${error.message}）`, { hideAfter: 5000 });
        loadFullGeometry();
        return null;
      });
    return mp.geometry.overviewPromise;
  }

  /**
   * 全量原始精度走向：单个文件包含所有线路的原始 polyline。
   * 到达后整体替换概览几何，此后全图线网、区间截取、出行方案都使用原始精度。
   */
  function loadFullGeometry() {
    if (mp.geometry.fullPromise) return mp.geometry.fullPromise;
    mp.geometry.fullPromise = fetch(versionQuery('./data/map/geometry-full.json'), { cache: 'no-cache' })
      .then(response => {
        if (!response.ok) throw new Error(`完整走向 HTTP ${response.status}`);
        return response.json();
      })
      .then(payload => {
        const geometry = codec ? codec.decodeOverviewGeometry(payload) : (payload.geometry || {});
        mp.geometry.full = geometry;
        let applied = 0;
        state.routes.forEach(route => {
          const key = routeKeyOf(route);
          const polyline = geometry[key];
          if (!polyline) return;
          route.polyline = polyline;
          mp.geometry.detailKeys.add(key);
          applied += 1;
        });
        mp.geometry.fullLoaded = true;
        mp.geometry.parsed.clear();
        mp.geometry.precise.clear();
        renderNetwork();
        scheduleGeometryRedraw();
        setStatus(`路网已切换为原始精度 · ${applied.toLocaleString('zh-CN')} 条线路`, { hideAfter: 2400 });
        return geometry;
      })
      .catch(error => {
        setStatus(`完整走向加载失败，继续使用抽稀走向（${error.message}）`, { hideAfter: 5000 });
        return null;
      });
    return mp.geometry.fullPromise;
  }

  /** 单条线路的原始精度走向：选中线路时才请求，命中缓存后不再重复加载。 */
  function loadLineGeometry(lineName) {
    if (!lineName) return Promise.resolve(null);
    // 全量原始走向已经就位时，单条线路无需再请求。
    if (mp.geometry.fullLoaded) return Promise.resolve(mp.geometry.full);
    if (mp.geometry.detail.has(lineName)) return Promise.resolve(mp.geometry.detail.get(lineName));
    if (mp.geometry.detailPromises.has(lineName)) return mp.geometry.detailPromises.get(lineName);
    const promise = fetch(versionQuery(`./data/map/lines/${lineSlug(lineName)}.json`), { cache: 'no-cache' })
      .then(response => {
        if (!response.ok) throw new Error(`线路 ${lineName} 走向 HTTP ${response.status}`);
        return response.json();
      })
      .then(payload => {
        const decoded = codec ? codec.decodeLineGeometry(payload) : payload;
        mp.geometry.detail.set(lineName, decoded.geometry || {});
        applyDetailGeometry(decoded.geometry || {});
        return decoded.geometry || {};
      })
      .catch(() => null)
      .then(result => {
        mp.geometry.detailPromises.delete(lineName);
        return result;
      });
    mp.geometry.detailPromises.set(lineName, promise);
    return promise;
  }

  function applyDetailGeometry(geometry) {
    let updated = 0;
    state.routes.forEach(route => {
      const key = routeKeyOf(route);
      const polyline = geometry[key];
      if (!polyline) return;
      route.polyline = polyline;
      mp.geometry.detailKeys.add(key);
      mp.geometry.precise.delete(key);
      mp.geometry.parsed.delete(key);
      updated += 1;
    });
    // 区间走向与站点坐标绑在一起，原始精度到达后要把当前选中对象按新走向重画一遍。
    if (updated) scheduleGeometryRedraw();
    return updated;
  }

  // ------------------------------------------------------------ 区间走向精度

  /**
   * 索引模式下首屏只有概览走向（25 米容差抽稀后的折线）。长线路平均点距可达数百米，
   * 站点在折线上往往没有对应顶点，用它截取区间会取到几百米外、甚至位于行进方向
   * 反侧的拐点 —— 画出来就是「先朝反方向拐一下再往前」。
   *
   * 因此区间取点一律等原始精度走向：未就绪时先用站序直连保证方向正确（线条不贴路，
   * 但不误导），明细到达后自动重绘成真实走向。完整数据模式（索引未启用）下
   * polyline 本身就是原始精度，直接可用。
   */
  function indexGeometryMode() {
    const data = window.MapPlusData || dataLayer;
    return Boolean(data && data.mode === 'index');
  }

  function hasPreciseGeometry(route) {
    if (!route) return false;
    if (!indexGeometryMode()) return Boolean(route.polyline);
    return mp.geometry.fullLoaded || mp.geometry.detailKeys.has(routeKeyOf(route));
  }

  function stopSequencePoints(route, fromIndex, toIndex) {
    const points = [];
    for (let index = fromIndex; index <= toIndex; index += 1) {
      const stop = route.stops && route.stops[index];
      if (!stop || !Number.isFinite(stop.latitude) || !Number.isFinite(stop.longitude)) continue;
      points.push([stop.latitude, stop.longitude]);
    }
    return points;
  }

  function routePathPoints(route) {
    const key = routeKeyOf(route);
    if (mp.geometry.precise.has(key)) return mp.geometry.precise.get(key);
    // renderNetwork 已经解析过的直接复用，避免全量精度下重复解析 24 万个点。
    const cached = mp.geometry.parsed.get(key);
    if (cached && cached.length > 1) return cached;
    const points = routeGeoLib ? routeGeoLib.parsePolyline(route.polyline) : null;
    const usable = points && points.length > 1 ? points : null;
    mp.geometry.precise.set(key, usable);
    return usable;
  }

  function requestGeometry(route) {
    if (!route || !route.source_line_name) return;
    if (mp.geometry.fullLoaded) return;
    if (mp.geometry.detail.has(route.source_line_name)) return;
    loadLineGeometry(route.source_line_name);
  }

  function scheduleGeometryRedraw() {
    if (mp.geometry.redrawTimer) return;
    mp.geometry.redrawTimer = setTimeout(() => {
      mp.geometry.redrawTimer = 0;
      redrawWithPreciseGeometry();
    }, 140);
  }

  /** 只替换线条，不动视野：重绘期间让 fitBounds 失效，结束后恢复原中心与缩放。 */
  function redrawWithPreciseGeometry() {
    const selected = state.selected;
    if (!selected) return;
    const center = map.getCenter();
    const zoom = map.getZoom();
    const previous = mp.url.applying;
    const fitBounds = map.fitBounds;
    const scroller = document.querySelector('.detail-panel');
    const scrollTop = scroller ? scroller.scrollTop : 0;
    mp.url.applying = true;
    map.fitBounds = function noopFitBounds() { return this; };
    try {
      if (selected.type === 'route') {
        selectRoute(selected.value, selected.originStop, selected.navigation);
      } else if (selected.type === 'itinerary') {
        selectItinerary(selected.value);
      }
      if (mp.reach.active && mp.reach.summary) drawReach(mp.reach.summary);
    } catch (error) {
      console.warn('[map-plus] 精度重绘失败，保留已画出的近似走向', error);
    } finally {
      map.fitBounds = fitBounds;
      mp.url.applying = previous;
      if (scroller) scroller.scrollTop = scrollTop;
      map.setView(center, zoom, { animate: false });
    }
  }

  function installRouteGeometry() {
    if (!routeGeoLib) return;
    wrapGlobal('pointsForStopRange', original => function patchedPointsForStopRange(route, fromIndex, toIndex) {
      if (!route || !Array.isArray(route.stops)) {
        return original.call(this, route, fromIndex, toIndex);
      }
      if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex) || fromIndex < 0 || toIndex <= fromIndex) {
        return [];
      }
      if (!hasPreciseGeometry(route)) {
        requestGeometry(route);
        // 概览走向虽然被抽稀，但投影取点不会跑到行进方向的反侧，
        // 先按它画近似走向比站点直连更贴合道路；原始精度到达后会重绘。
        const coarse = routePathPoints(route);
        const approximate = coarse ? routeGeoLib.rangePoints(coarse, route.stops, fromIndex, toIndex) : null;
        return approximate || stopSequencePoints(route, fromIndex, toIndex);
      }
      const points = routePathPoints(route);
      if (!points) return stopSequencePoints(route, fromIndex, toIndex);
      const segment = routeGeoLib.rangePoints(points, route.stops, fromIndex, toIndex);
      return segment || stopSequencePoints(route, fromIndex, toIndex);
    });
  }

  // ------------------------------------------------------------ 路网绘制

  /**
   * 全览线路要画的区间。1 元起步线路只画标注过的 1 元可乘区间，
   * 非 1 元区间不能因为聚合渲染绕开 app.js 的裁剪而重新露出来。
   */
  function networkRanges(route) {
    const stops = route && route.stops;
    const stopCount = Array.isArray(stops) ? stops.length : 0;
    if (!stopCount) return [];
    const entry = state.fareIntervals && state.fareIntervals.get(routeKeyOf(route));
    if (routeGeoLib && typeof routeGeoLib.visibleRanges === 'function') {
      return routeGeoLib.visibleRanges(route.fare_type, entry, stopCount);
    }
    // 几何库未加载时退回「整条」，与 app.js 无区间数据时的行为一致。
    return [[0, stopCount - 1]];
  }

  function renderNetwork() {
    if (typeof lineLayer === 'undefined' || !lineLayer) return;
    lineLayer.clearLayers();
    useOverviewBounds();
    const groups = new Map();
    state.routes.forEach(route => {
      const points = coordsFor(route);
      if (!points) return;
      const variable = route.fare_type === 'starts_at_one';
      const color = colorForRoute(route);
      const key = `${color}|${variable ? 'variable' : 'standard'}`;
      if (!groups.has(key)) groups.set(key, { color, variable, lines: [] });
      const group = groups.get(key);
      networkRanges(route).forEach(([fromIndex, toIndex]) => {
        const segment = fromIndex === 0 && toIndex === route.stops.length - 1
          ? points
          : (routeGeoLib ? routeGeoLib.rangePoints(points, route.stops, fromIndex, toIndex) : null)
            || stopSequencePoints(route, fromIndex, toIndex);
        if (segment && segment.length > 1) group.lines.push(segment);
      });
    });
    // 同色同线宽合并成一条多段线，把上千个 Leaflet 图层压到个位数。
    groups.forEach(group => {
      L.polyline(group.lines, {
        renderer: lineRenderer, pane: 'networkLines', color: group.color,
        weight: group.variable ? 2.8 : 2, opacity: group.variable ? 0.55 : 0.4, interactive: false
      }).addTo(lineLayer);
    });
  }

  function installNetworkRenderer() {
    const installed = wrapGlobal('drawNetwork', original => function patchedDrawNetwork(...args) {
      const routes = state.routes;
      const stops = state.physicalStops;
      // 原实现逐条线路建 polyline、逐站建 marker（7,000+ 个图层）。这里临时清空，
      // 让原函数只负责清理图层，绘制交给聚合渲染器统一完成。
      state.routes = [];
      state.physicalStops = [];
      try {
        original.apply(this, args);
      } finally {
        state.routes = routes;
        state.physicalStops = stops;
      }
      useOverviewBounds();
      renderNetwork();
      renderStops();
    });
    return installed;
  }

  // --------------------------------------------------------- 站点聚合渲染

  function stopsVisible() {
    return typeof stopLayer !== 'undefined' && stopLayer && map.hasLayer(stopLayer);
  }

  function visibleStops() {
    const bounds = map.getBounds().pad(0.05);
    return state.physicalStops.filter(stop =>
      stop.overviewRoutes && stop.overviewRoutes.size &&
      Number.isFinite(stop.latitude) && Number.isFinite(stop.longitude) &&
      bounds.contains([stop.latitude, stop.longitude]));
  }

  function drawSingleStops(stops) {
    // 全部直接画点：不聚合、不按距离截断，任何缩放级别都看到所有站点。
    stops.forEach(stop => {
      L.circleMarker([stop.latitude, stop.longitude], {
        renderer: stopRenderer, pane: 'networkStops', radius: 4.5,
        weight: 1, color: '#fff', fillColor: '#f4a62a', fillOpacity: 0.88
      }).bindTooltip(stopDisplayName(stop), { className: 'stop-tip', direction: 'top' })
        .on('click', () => selectStop(stop))
        .addTo(stopLayer);
    });
    mp.cluster.rendered = stops.length;
  }

  function renderStops() {
    if (typeof stopLayer === 'undefined' || !stopLayer) return;
    if (!state.physicalStops.length) return;
    const visible = stopsVisible();
    stopLayer.clearLayers();
    if (!visible) return;
    const stops = visibleStops();
    if (!stops.length) return;
    drawSingleStops(stops);
    // 1 元高亮期间重绘站点（平移/缩放后）要保持压暗状态。
    if (mp.reach.active) {
      mp.reach.stopsDimmed = null;
      dimStops(true);
    }
  }

  const scheduleStops = debounce(() => renderStops(), 120);

  function installClusters() {
    map.on('moveend zoomend', scheduleStops);
    map.on('resize', scheduleStops);
    // 用户重新打开站点图层时立即补画（原按钮只做 addLayer）。
    const toggle = document.getElementById('toggle-stops');
    if (toggle) toggle.addEventListener('click', () => setTimeout(() => renderStops(), 30));
  }

  // ------------------------------------------------------------ 检索增强

  function buildSearchIndex() {
    if (mp.search.index) return mp.search.index;
    const groups = state.physicalStops.filter(group => group.routes && group.routes.size);
    mp.search.groups = new Map(groups.map(group => [group.groupId, group]));
    const stations = searchLib.buildStations(groups.map(group => ({
      key: group.groupId,
      name: stationDisplayName(group),
      aliases: group.aliases || [stationDisplayName(group)],
      latitude: group.latitude,
      longitude: group.longitude,
      lineNames: [...new Set([...group.routes.values()].map(route => route.source_line_name))],
      routeCount: group.routes.size
    })), { mergeMeters: 300 });
    mp.search.stations = new Map();
    stations.forEach(station => {
      mp.search.stations.set(station.name, station);
      (station.aliases || []).forEach(alias => {
        if (!mp.search.stations.has(alias)) mp.search.stations.set(alias, station);
      });
    });
    mp.search.index = searchLib.buildIndex({
      lines: [...state.lines.entries()].map(([name, routes]) => ({ name, directions: routes.length })),
      stations,
      charInitials: (window.__mapIndexMeta && window.__mapIndexMeta.initials) || {}
    });
    return mp.search.index;
  }

  function groupForStation(station) {
    if (!station) return null;
    const keys = station.keys || [];
    for (const key of keys) {
      const group = mp.search.groups.get(key);
      if (group) return group;
    }
    return null;
  }

  function resultRow(inner, attributes) {
    const attrs = Object.keys(attributes || {}).map(key => `${key}="${escapeHtml(attributes[key])}"`).join(' ');
    return `<button type="button" class="result-item mp-result" ${attrs}>${inner}</button>`;
  }

  function lineRow(hit) {
    const matched = Array.isArray(hit.matchedStops) && hit.matchedStops.length
      ? ` · 经过 ${hit.matchedStops.slice(0, 2).map(escapeHtml).join('、')}` : '';
    return resultRow(
      `<span class="mp-type mp-type-line">线路</span>
       <strong>${escapeHtml(hit.name)}</strong>
       <small>${hit.directions} 个方向${matched}</small>`,
      { 'data-mp-line': hit.name }
    );
  }

  function stopRow(hit) {
    const served = Array.isArray(hit.servedBy) && hit.servedBy.length
      ? `经停 ${hit.servedBy.slice(0, 2).map(escapeHtml).join('、')}`
      : (hit.lineNames || []).slice(0, 3).map(escapeHtml).join(' / ');
    const positions = hit.positions > 1 ? `<span class="mp-positions">×${hit.positions} 处</span>` : '';
    const alias = hit.matchedAlias && hit.matchedAlias !== hit.name ? ` · 别名 ${escapeHtml(hit.matchedAlias)}` : '';
    const detail = [served, `${hit.routeCount} 个线路方向`].filter(Boolean).join(' · ');
    return resultRow(
      `<span class="mp-type mp-type-stop">站点</span>
       <strong>${escapeHtml(hit.name)}${positions}</strong>
       <small>${detail}${alias}</small>`,
      { 'data-mp-stop': hit.name }
    );
  }

  // 结果标题里的「已显示 / 命中总数」，避免 12 条结果配 80 的口径歧义。
  function countBadge(shown, total) {
    if (total > shown) return `<span class="mp-group-count">${shown} / 共 ${total}</span>`;
    return `<span class="mp-group-count">${shown}</span>`;
  }

  function renderSearchResults(result) {
    const box = document.getElementById('search-results');
    if (!box) return;
    mp.search.active = -1;
    mp.search.flat = [];
    if (!result || (!result.lineHits.length && !result.stopHits.length)) {
      box.innerHTML = `<div class="result-item mp-empty"><small>没有找到匹配结果。可试试拼音首字母（如 jas）、去掉一个字，或「71路 静安寺」这种线路+站点写法。</small></div>`;
      box.classList.add('visible');
      return;
    }
    const lineSection = () => {
      if (!result.lineHits.length) return '';
      return `<div class="mp-group" data-mp-group="line">
        <p class="mp-group-title">线路${countBadge(result.lineHits.length, result.totals.lines)}</p>
        ${result.lineHits.map(hit => lineRow(hit)).join('')}
      </div>`;
    };
    const stopSection = () => {
      if (!result.stopHits.length) return '';
      return `<div class="mp-group" data-mp-group="stop">
        <p class="mp-group-title">站点${countBadge(result.stopHits.length, result.totals.stops)}
          <span class="mp-group-hint">同名多坐标已按大站合并</span></p>
        ${result.stopHits.map(hit => stopRow(hit)).join('')}
      </div>`;
    };
    const hint = result.intent === 'mixed'
      ? `<p class="mp-search-hint">按「线路 + 站点」组合检索：${result.tokens.map(escapeHtml).join(' · ')}</p>` : '';
    box.innerHTML = state.mode === 'stop'
      ? `${hint}${stopSection()}${lineSection()}`
      : `${hint}${lineSection()}${stopSection()}`;
    // 键盘上下键的顺序与 DOM 顺序保持一致（切换检索模式时两段顺序会交换）。
    mp.search.flat = [...box.querySelectorAll('[data-mp-line], [data-mp-stop]')].map(node => ({
      type: node.hasAttribute('data-mp-line') ? 'line' : 'stop',
      value: node.dataset.mpLine || node.dataset.mpStop,
      node
    }));
    mp.search.active = -1;
    box.classList.add('visible');
    box.querySelectorAll('[data-mp-line]').forEach(node => {
      node.onclick = () => {
        hideSearchResults();
        focusLine(node.dataset.mpLine, '');
      };
    });
    box.querySelectorAll('[data-mp-stop]').forEach(node => {
      node.onclick = () => {
        hideSearchResults();
        const station = mp.search.stations.get(node.dataset.mpStop);
        const group = groupForStation(station);
        if (group) selectStop(group);
        else focusStop({ name: node.dataset.mpStop, coordinate: null });
      };
    });
  }

  function hideSearchResults() {
    const box = document.getElementById('search-results');
    if (box) { box.classList.remove('visible'); box.innerHTML = ''; }
    mp.search.flat = [];
    mp.search.active = -1;
  }

  function handleResultKeydown(event) {
    if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key) || !mp.search.flat.length) return;
    event.preventDefault();
    if (event.key === 'Enter') {
      const item = mp.search.flat[mp.search.active];
      if (item && item.node) item.node.click();
      return;
    }
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const total = mp.search.flat.length;
    mp.search.active = (mp.search.active + delta + total) % total;
    mp.search.flat.forEach((item, index) => item.node.classList.toggle('mp-active', index === mp.search.active));
    mp.search.flat[mp.search.active].node.scrollIntoView({ block: 'nearest' });
  }

  function installSearch() {
    if (!searchLib) return;
    wrapGlobal('search', original => function patchedSearch(value) {
      if (state.mode === 'trip' || !state.physicalStops.length) return original.call(this, value);
      const query = String(value == null ? '' : value).trim();
      if (!query) { hideSearchResults(); return undefined; }
      let result = null;
      try {
        result = searchLib.search(buildSearchIndex(), query, { lineLimit: 12, stopLimit: 24 });
      } catch (error) {
        console.warn('[map-plus] 增强检索失败，回落原始搜索', error);
        return original.call(this, value);
      }
      renderSearchResults(result);
      return undefined;
    });

    const input = document.getElementById('search-input');
    if (input) {
      input.addEventListener('keydown', handleResultKeydown);
      input.addEventListener('focus', () => {
        if (input.value.trim()) search(input.value);
        if (mp.sheet.install && mp.sheet.state === 'peek') setSheet('half');
      });
    }

    // 出行页的站点候选也走同一套拼音/模糊匹配，保证三个输入框的检索手感一致。
    if (typeof tripMatches === 'function') {
      wrapGlobal('tripMatches', original => function patchedTripMatches(value) {
        const query = String(value == null ? '' : value).trim();
        if (!query || !state.physicalStops.length) return original.call(this, value);
        let result = null;
        try {
          result = searchLib.search(buildSearchIndex(), query, { lineLimit: 0, stopLimit: 30 });
        } catch (error) {
          console.warn('[map-plus] 增强检索失败（trip 建议），回落原始匹配', error);
          return original.call(this, value);
        }
        const groups = [];
        result.stopHits.forEach(hit => {
          const group = groupForStation(mp.search.stations.get(hit.name));
          if (group && !groups.includes(group)) groups.push(group);
        });
        return groups.length ? groups.slice(0, 20) : original.call(this, value);
      });
    }
  }

  // --------------------------------------------------------- 深链接与历史

  function currentView() {
    const center = map.getCenter();
    return urlLib.formatView({ center: [center.lat, center.lng], zoom: map.getZoom() });
  }

  function snapshot() {
    return {
      line: mp.url.state.line || '',
      direction: mp.url.state.direction || '',
      stop: mp.url.state.stop ? { name: mp.url.state.stop.name, coordinate: mp.url.state.stop.coordinate } : null,
      view: mp.url.state.view || '',
      mode: state.mode
    };
  }

  function historyKind(preferred) {
    return (mp.url.ready && preferred === 'push') ? 'push' : 'replace';
  }

  function writeUrl(kind) {
    if (!urlLib || !mp.url.ready) return;
    const state_ = snapshot();
    const signature = urlLib.signature(state_);
    if (signature === mp.url.lastSignature) return;
    const search = urlLib.format(state_, location.search);
    const url = `${location.pathname}${search}${location.hash}`;
    try {
      if (kind === 'push') history.pushState({ mp: state_ }, '', url);
      else history.replaceState({ mp: state_ }, '', url);
      mp.url.lastSignature = signature;
    } catch (error) {
      // 极端环境（如 file:// 的某些浏览器）不允许写历史，忽略即可，不影响页面使用。
      console.warn('[map-plus] URL 状态写入失败（不影响页面使用）', error);
    }
  }

  function recordNavigation(update, mode) {
    if (mp.url.applying || !urlLib) return;
    mp.url.pinnedView = null;
    Object.assign(mp.url.state, update);
    if (!mp.url.state.view) mp.url.state.view = currentView();
    writeUrl(historyKind(mode || 'push'));
  }

  function resolveLineRoute(lineName, direction) {
    const routes = state.lines.get(lineName) || [];
    if (!routes.length) return null;
    if (direction) {
      const exact = routes.find(route => route.direction === direction);
      if (exact) return exact;
    }
    return routes.length === 1 ? routes[0] : null;
  }

  function focusLine(lineName, direction) {
    if (!lineName || !state.lines.has(lineName)) return false;
    loadLineGeometry(lineName);
    const route = resolveLineRoute(lineName, direction);
    if (route) selectRoute(route, null, null);
    else selectLine(lineName);
    return true;
  }

  function resolveStopByName(name, coordinate) {
    if (!name) return null;
    const normalized = searchLib ? searchLib.normalize(name) : name;
    let best = null;
    let bestScore = -Infinity;
    state.physicalStops.forEach(group => {
      const aliases = (group.aliases && group.aliases.length ? group.aliases : [group.name])
        .map(alias => (searchLib ? searchLib.normalize(alias) : alias));
      let score = -Infinity;
      if (aliases.includes(normalized)) score = 1000;
      else if (aliases.some(alias => alias.includes(normalized) || normalized.includes(alias))) score = 400;
      if (score === -Infinity) return;
      score += Math.min(300, (group.routes ? group.routes.size : 0) * 2);
      if (coordinate) {
        score -= Math.min(600, distanceMeters(group.latitude, group.longitude, coordinate[0], coordinate[1]) / 10);
      }
      if (score > bestScore) { bestScore = score; best = group; }
    });
    return best;
  }

  function focusStop(reference, options) {
    if (!reference || !reference.name) return false;
    const group = resolveStopByName(reference.name, reference.coordinate);
    if (!group) return false;
    // 只有从链接/历史恢复时才套用地址里的视野，普通点击保持地图自身的定位动画。
    const view = options && options.useView && mp.url.state.view
      ? urlLib.parseView(mp.url.state.view) : null;
    selectStop(group, view ? { displayView: view } : {});
    return true;
  }

  function applySnapshot(target, options) {
    if (!target) return;
    const config = options || {};
    mp.url.applying = true;
    // app.js 载入完成时会先做一次 fitBounds 动画，若不停掉会覆盖这里要恢复的视野。
    map.stop();
    let invalid = false;
    try {
      mp.url.state.line = target.line || '';
      mp.url.state.direction = target.direction || '';
      mp.url.state.stop = target.stop && target.stop.name
        ? { name: target.stop.name, coordinate: target.stop.coordinate || null } : null;
      mp.url.state.view = typeof target.view === 'string' ? target.view : (urlLib ? urlLib.formatView(target.view) : '');
      const view = urlLib ? urlLib.parseView(mp.url.state.view) : null;
      if (view) map.setView(view.center, view.zoom, { animate: false });
      if (target.mode && target.mode !== state.mode) setSearchMode(target.mode, { keepFocus: true });

      let handled = false;
      if (mp.url.state.line) handled = focusLine(mp.url.state.line, mp.url.state.direction);
      if (!handled && mp.url.state.stop) handled = focusStop(mp.url.state.stop, { useView: true });
      if (!handled && (mp.url.state.line || mp.url.state.stop)) {
        // 地址里的线路/站点在当前数据里找不到：退回全图，并把无效参数从地址里去掉。
        invalid = true;
        mp.url.state.line = '';
        mp.url.state.direction = '';
        mp.url.state.stop = null;
      }
      if (!handled) {
        if (config.initial && !view) showAll();
        else showAll(view || null);
      }
      if (view) {
        // 链接里显式给了 view 时以链接为准（线路/站点默认会 fitBounds / flyTo）。
        mp.url.pinnedView = view;
        reapplyPinnedView();
        setTimeout(() => { mp.url.pinnedView = null; }, 4000);
      }
    } finally {
      mp.url.applying = false;
      if (urlLib) mp.url.lastSignature = urlLib.signature(snapshot());
    }
    if (invalid) {
      mp.url.lastSignature = '';
      writeUrl('replace');
    }
  }

  // 线路明细走向是异步补上的，补完后会重绘一次；重绘时的 fitBounds 不能把
  // 链接里指定的视野顶掉，这里统一兜住。
  function reapplyPinnedView(attempt) {
    const view = mp.url.pinnedView;
    if (!view) return;
    map.stop();
    map.setView(view.center, view.zoom, { animate: false });
    // Leaflet 的缩放动画不受 map.stop() 控制，动画收尾可能再次改写视野（线路默认
    // fitBounds 会走动画），因此延迟校验一次，最多补两次。
    const round = attempt || 0;
    if (round >= 2) return;
    setTimeout(() => {
      if (!mp.url.pinnedView) return;
      const zoomDrift = Math.abs(map.getZoom() - view.zoom);
      const centerDrift = map.getCenter().distanceTo(L.latLng(view.center));
      if (zoomDrift > 0.05 || centerDrift > 30) reapplyPinnedView(round + 1);
    }, 340);
  }

  function installDeepLinks() {
    if (!urlLib) return;

    wrapGlobal('selectLine', original => function patchedSelectLine(name, ...rest) {
      const result = original.call(this, name, ...rest);
      recordNavigation({ line: name || '', direction: '', stop: null }, 'push');
      expandSheetForSelection();
      return result;
    });
    wrapGlobal('selectRoute', original => function patchedSelectRoute(route, originStop, navigation) {
      const result = original.call(this, route, originStop, navigation);
      if (route) {
        const ref = originStop ? stopRef(originStop) : null;
        recordNavigation({
          line: route.source_line_name,
          direction: route.direction,
          stop: ref
        }, 'push');
        // 概览走向只是抽稀版本，拿到原始精度后重绘一次当前线路。
        const lineName = route.source_line_name;
        if (mp.geometry.fullLoaded || mp.geometry.detail.has(lineName)) {
          // 已是原始精度（全量包或按线路明细），无需再加载
        } else {
          loadLineGeometry(lineName).then(geometry => {
            if (!geometry) return;
            const current = state.selected;
            if (!current || current.type !== 'route' || current.value !== route) return;
            mp.url.applying = true;
            try {
              selectRoute(route, originStop, navigation);
              reapplyPinnedView();
            } finally {
              mp.url.applying = false;
            }
          });
        }
      }
      expandSheetForSelection();
      return result;
    });
    wrapGlobal('selectStop', original => function patchedSelectStop(stop, options) {
      const result = original.call(this, stop, options);
      recordNavigation({ line: '', direction: '', stop: stopRef(stop) }, 'push');
      expandSheetForSelection();
      return result;
    });
    wrapGlobal('selectNearbyStops', original => function patchedSelectNearby(originStop, options) {
      const result = original.call(this, originStop, options);
      recordNavigation({ line: '', direction: '', stop: stopRef(originStop) }, 'push');
      expandSheetForSelection();
      return result;
    });
    wrapGlobal('showAll', original => function patchedShowAll(...args) {
      const result = original.apply(this, args);
      if (!mp.url.applying) {
        mp.url.state.line = '';
        mp.url.state.direction = '';
        mp.url.state.stop = null;
        mp.url.state.view = currentView();
        writeUrl(historyKind('push'));
      }
      return result;
    });

    // 工具栏的「全图展示」在 app.js 里用 `onclick = showAll` 直接绑定了函数引用，
    // 点击时不会经过上面的包装函数，这里补一个监听器同步地址状态。
    const showAllButton = document.getElementById('show-all');
    if (showAllButton) {
      showAllButton.addEventListener('click', () => {
        if (mp.url.applying) return;
        mp.url.pinnedView = null;
        mp.url.state.line = '';
        mp.url.state.direction = '';
        mp.url.state.stop = null;
        mp.url.state.view = currentView();
        writeUrl(historyKind('push'));
      });
    }

    // 平移/缩放只更新 view 参数，不产生历史记录。
    const replaceView = debounce(() => {
      if (mp.url.applying) return;
      const view = currentView();
      if (!view) return;
      const previous = urlLib.parseView(mp.url.state.view);
      const next = urlLib.parseView(view);
      if (previous && next && urlLib.sameView(previous, next)) return;
      mp.url.state.view = view;
      writeUrl('replace');
    }, 260);
    map.on('moveend zoomend', replaceView);
    map.on('dragstart', () => { if (!mp.url.applying) mp.url.pinnedView = null; });

    window.addEventListener('popstate', event => {
      const target = (event.state && event.state.mp) || urlLib.parse(location.search);
      applySnapshot(target, { fromHistory: true });
    });
  }

  // ------------------------------------------------------- 1 元可达范围高亮

  /**
   * 站点详情里的「高亮 1 元可达范围」：把本站所有线路方向、不考虑换乘、1 元能坐到的
   * 区间一次画出来。区间口径完全复用 app.js 的 reachableInterval（0 元免费 / 固定 1 元全程 /
   * 分段计价按人工标注的最远到站），因此和「点击线路查看区间」看到的结果一致。
   */
  function reachEntriesAtStop(stop) {
    const entries = [];
    let unknown = 0;
    if (typeof routeEntriesAtStop !== 'function') return { entries, unknown };

    // 物理大站可能合并了同一方向的多个站（环线首尾同名站、对向站台各停一处）。
    // routeEntriesAtStop 只保留最后加入的成员站，若那是方向末站，固定票价从它出发
    // 算不出「向前」的范围。这里按线路收集大站内所有成员站，取最靠前的站序作起点，
    // 让 0 元/1 元方向覆盖整条线路（免费线路本来就全程可坐）。
    const memberRouteStops = new Map();
    if (stop && stop.isPhysicalGroup && Array.isArray(stop.members)) {
      stop.members.forEach(member => {
        (member.routes || new Map()).forEach((route, key) => {
          if (!memberRouteStops.has(key)) memberRouteStops.set(key, []);
          memberRouteStops.get(key).push(member.routeStops?.get(key) || member);
        });
      });
    }

    routeEntriesAtStop(stop).forEach(item => {
      const route = item && item.route;
      if (!route || !Array.isArray(route.stops) || route.stops.length < 2) { unknown += 1; return; }
      const fixedFare = route.fare_type === 'fixed_one' || route.fare_type === 'fixed_zero';
      const key = `${route.source_line_name}|${route.amap_line_id}`;
      let intervals = [];
      if (memberRouteStops.has(key)) {
        intervals = memberRouteStops.get(key)
          .map(routeStop => typeof reachableInterval === 'function'
            ? reachableInterval(route, routeStop) : null)
          .filter(Boolean);
      }
      if (!intervals.length && typeof reachableInterval === 'function') {
        const interval = reachableInterval(route, item.routeStop || stop);
        if (interval) intervals.push(interval);
      }
      // 固定票价从哪个成员站上车都能坐完全程，取最靠前的站序覆盖最多站点。
      intervals.sort((left, right) => left.originIndex - right.originIndex);
      const interval = intervals[0];
      // 分段计价但未标注 1 元区间的方向算不出范围，只统计不绘制。
      if (!interval || (!fixedFare && !interval.annotated)) { unknown += 1; return; }
      entries.push({
        route,
        key,
        lineName: route.source_line_name,
        direction: route.direction,
        fareType: route.fare_type,
        originIndex: interval.originIndex,
        farthestIndex: fixedFare ? null : interval.farthestIndex,
        stops: route.stops
      });
    });
    return { entries, unknown };
  }

  function reachColor(direction) {
    // 线色统一复用 app.js 的 colorForRoute：0 元橙色、1 元起步粉红、其余按线路名取色，
    // 这样地图上的颜色和左侧行首圆点、以及全图线网是同一套视觉语言。
    if (direction.route && typeof colorForRoute === 'function') {
      try {
        const color = colorForRoute(direction.route);
        if (color) return color;
      } catch (error) { console.warn('[map-plus] 1 元高亮取色失败，使用兜底色', error); }
    }
    return REACH_ACCENT;
  }

  /**
   * 高亮必须盖在站点聚合气泡（markerPane，z-index 600）之上，否则城市级视图里
   * 气泡会把高亮点和线全挡住。这里单独建一个 620 的 pane，并关闭指针事件：
   * canvas 一旦接收点击，下面的气泡就点不动了。
   */
  function reachPaint() {
    const options = { interactive: false };
    if (!mp.reach.renderer && map.getPane('mpReach')) {
      mp.reach.renderer = L.canvas({ pane: 'mpReach', padding: 0.5 });
    }
    if (mp.reach.renderer) {
      options.pane = 'mpReach';
      options.renderer = mp.reach.renderer;
    } else {
      options.pane = 'routeFocus';
      if (typeof focusRenderer !== 'undefined' && focusRenderer) options.renderer = focusRenderer;
    }
    return options;
  }

  function ensureReachPane() {
    if (map.getPane('mpReach')) return;
    const pane = map.createPane('mpReach');
    pane.style.zIndex = '620';
    pane.style.pointerEvents = 'none';
    mp.reach.renderer = null;
  }

  /** 高亮期间压暗整张线网，突出 1 元范围；恢复时按图层原透明度还原。 */
  function dimNetwork(dim) {
    if (typeof lineLayer === 'undefined' || !lineLayer || typeof lineLayer.eachLayer !== 'function') return;
    if (dim) {
      if (mp.reach.dimmed) return;
      mp.reach.dimmed = [];
      lineLayer.eachLayer(layer => {
        if (typeof layer.setStyle !== 'function') return;
        mp.reach.dimmed.push([layer, layer.options ? layer.options.opacity : undefined]);
        layer.setStyle({ opacity: 0.08 });
      });
    } else if (mp.reach.dimmed) {
      mp.reach.dimmed.forEach(item => {
        const [layer, opacity] = item;
        if (layer && typeof layer.setStyle === 'function' && opacity != null) layer.setStyle({ opacity });
      });
      mp.reach.dimmed = null;
    }
  }

  /** 高亮期间压暗站点标记（缩放级别不同时分别是 canvas 散点和 divIcon 气泡）。 */
  function dimStops(dim) {
    if (typeof stopLayer === 'undefined' || !stopLayer || typeof stopLayer.eachLayer !== 'function') return;
    if (dim) {
      if (mp.reach.stopsDimmed) return;
      mp.reach.stopsDimmed = [];
      document.documentElement.setAttribute('data-mp-reach', '');
      stopLayer.eachLayer(layer => {
        if (typeof layer.setStyle !== 'function' || !layer.options) return;
        mp.reach.stopsDimmed.push([layer, layer.options.opacity, layer.options.fillOpacity]);
        layer.setStyle({ opacity: 0.32, fillOpacity: 0.16 });
      });
    } else if (mp.reach.stopsDimmed) {
      mp.reach.stopsDimmed.forEach(item => {
        const [layer, opacity, fillOpacity] = item;
        if (!layer) return;
        if (typeof layer.setStyle === 'function') {
          layer.setStyle({
            opacity: opacity == null ? 1 : opacity,
            fillOpacity: fillOpacity == null ? 0.88 : fillOpacity
          });
        }
      });
      mp.reach.stopsDimmed = null;
      document.documentElement.removeAttribute('data-mp-reach');
    } else {
      document.documentElement.removeAttribute('data-mp-reach');
    }
  }

  function clearReach() {
    if (mp.reach.layer) {
      mp.reach.layer.clearLayers();
      if (typeof focusLayer !== 'undefined' && focusLayer.hasLayer(mp.reach.layer)) {
        focusLayer.removeLayer(mp.reach.layer);
      }
    }
    dimNetwork(false);
    dimStops(false);
    mp.reach.active = false;
    mp.reach.summary = null;
    mp.reach.stop = null;
    mp.reach.items = [];
    document.querySelectorAll('.yuan-reach-panel').forEach(node => node.remove());
    document.querySelectorAll('[data-yuan-reach]').forEach(button => {
      button.classList.remove('active');
      button.setAttribute('aria-pressed', 'false');
      const label = button.querySelector('span');
      if (label) label.textContent = '高亮 1 元可达范围';
    });
  }

  function drawReach(summary) {
    ensureReachPane();
    if (!mp.reach.layer) mp.reach.layer = L.layerGroup();
    const layer = mp.reach.layer;
    layer.clearLayers();
    if (typeof focusLayer !== 'undefined') {
      if (!focusLayer.hasLayer(layer)) layer.addTo(focusLayer);
    } else {
      layer.addTo(map);
    }
    const paint = reachPaint();
    dimNetwork(true);
    dimStops(true);

    mp.reach.items = summary.directions.map(direction => {
      const color = reachColor(direction);
      const points = typeof pointsForStopRange === 'function' && direction.route
        ? pointsForStopRange(direction.route, direction.fromIndex, direction.toIndex)
        : direction.stops.map(stop => stop.coordinate).filter(Boolean);
      if (points && points.length > 1) {
        // 白色描边 + 彩色线：多方向重叠时也能看清每条各自的走向。
        L.polyline(points, Object.assign({}, paint, { color: '#ffffff', weight: 10, opacity: .5 })).addTo(layer);
        L.polyline(points, Object.assign({}, paint, { color, weight: 5.5, opacity: .95 })).addTo(layer);
      }
      // 每条方向的「1 元最远到站」画成白心圆环，一眼能看出 1 元边界在哪。
      if (direction.farthest.coordinate) {
        L.circleMarker(direction.farthest.coordinate, Object.assign({}, paint, {
          radius: 8, color, weight: 4, fillColor: '#ffffff', fillOpacity: 1
        })).addTo(layer);
      }
      return { points: points || [], color, direction };
    });

    // 可达站点：白心深色描边的点位。线路色有冷暖两类（0 元橙、1 元起步粉红、其余按线路名），
    // 中性配色才能在所有线色上都读得出来，也不会和青色聚合气泡混在一起。
    // 视野越远点越大只会糊成一片，因此按当前缩放分档，手机再收一档。
    const zoom = map.getZoom();
    const base = zoom >= 15 ? 5.4 : zoom >= 13 ? 4 : 3.1;
    const radius = base * (window.innerWidth <= 760 ? 0.86 : 1);
    summary.stops.slice(0, REACH_STOP_LIMIT).forEach(stop => {
      L.circleMarker(stop.coordinate, Object.assign({}, paint, {
        radius, color: '#20323f', weight: 1.5, fillColor: '#ffffff', fillOpacity: 1
      })).addTo(layer);
    });
  }

  function reachRowMarkup(item, index) {
    const direction = item.direction;
    const badge = direction.kind === 'free' ? '免费' : '1 元';
    return `<button type="button" class="yuan-reach-row" data-reach-row="${index}">
      <span class="yuan-reach-swatch" style="background:${item.color}" aria-hidden="true"></span>
      <span class="yuan-reach-line"><strong>${escapeHtml(direction.lineName)}</strong><small>${escapeHtml(direction.direction)}</small></span>
      <span class="yuan-reach-meta"><strong>${escapeHtml(direction.farthest.name)}</strong><small>${direction.stopCount} 站 · ${escapeHtml(YuanReachLib.formatKilometers(direction.meters))} · ${badge}</small></span>
    </button>`;
  }

  function reachPanelMarkup(summary, unknown) {
    const totals = summary.totals;
    const notes = [];
    if (totals.freeDirections) notes.push(`${totals.freeDirections} 个 0 元方向按免费计入`);
    if (unknown) notes.push(`${unknown} 个方向未标注 1 元区间，未计入`);
    if (summary.stops.length > REACH_STOP_LIMIT) {
      notes.push(`可达站点过多，地图上只画前 ${REACH_STOP_LIMIT} 个`);
    }
    return `<section class="yuan-reach-panel" aria-label="1 元可达范围">
      <header class="yuan-reach-head">
        <div><strong>1 元可达范围</strong><small>本站出发 · 不换乘 · ${totals.directions} 个方向 / ${totals.stops} 个站点</small></div>
        <button type="button" class="yuan-reach-close" data-reach-close aria-label="关闭 1 元可达范围">✕</button>
      </header>
      <div class="yuan-reach-list">${mp.reach.items.map(reachRowMarkup).join('')}</div>
      <p class="yuan-reach-note">${notes.length ? escapeHtml(notes.join('；')) : '范围按各方向 1 元最远到站计算，含 0 元免费线路。'}</p>
    </section>`;
  }

  /** 移动端底部抽屉会挡住下半屏，把高亮范围往可视区域里挤，避免“高亮了但看不见”。 */
  function reachFitOptions() {
    const base = 40;
    if (!document.documentElement.hasAttribute('data-mp-sheet')) {
      return { paddingTopLeft: [base, base], paddingBottomRight: [base, base], maxZoom: 16 };
    }
    const metrics = sheetMetrics();
    const visible = metrics[mp.sheet.state] || metrics.peek;
    const bottom = base + Math.round(Math.min(visible, window.innerHeight * 0.45));
    return { paddingTopLeft: [base, base], paddingBottomRight: [base, bottom], maxZoom: 16 };
  }

  function fitReachBounds(bounds) {
    if (!bounds) return;
    try {
      map.fitBounds(L.latLngBounds(bounds), reachFitOptions());
    } catch (error) { console.warn('[map-plus] 1 元高亮视野调整失败', error); }
  }

  function openReach(stop, button, actions) {
    const { entries, unknown } = reachEntriesAtStop(stop);
    if (!entries.length) {
      setStatus('本站暂无可确认的 1 元区间', { hideAfter: 3200 });
      return;
    }
    const summary = YuanReachLib.computeReach(entries, {
      origin: {
        name: typeof stopDisplayName === 'function' ? stopDisplayName(stop) : stop.name,
        coordinate: [stop.latitude, stop.longitude]
      }
    });
    if (!summary.directions.length) {
      setStatus('本站的线路方向都没有可用的 1 元区间', { hideAfter: 3200 });
      return;
    }
    mp.reach.active = true;
    mp.reach.summary = summary;
    mp.reach.stop = stop;
    // computeReach 只做纯计算，不持有线路对象；这里把 route 挂回去，
    // 绘制时才能复用 app.js 的线路配色。
    const routeByKey = new Map(entries.map(entry => [entry.key, entry.route]));
    summary.directions.forEach(direction => {
      direction.route = routeByKey.get(direction.key) || null;
    });
    drawReach(summary);

    actions.insertAdjacentHTML('afterend', reachPanelMarkup(summary, unknown));
    const panel = actions.nextElementSibling;
    if (panel && panel.classList.contains('yuan-reach-panel')) {
      const close = panel.querySelector('[data-reach-close]');
      if (close) close.onclick = () => clearReach();
      panel.querySelectorAll('[data-reach-row]').forEach(row => {
        row.onclick = () => {
          const item = mp.reach.items[Number(row.dataset.reachRow)];
          if (!item || item.points.length < 2) return;
          fitReachBounds(item.points);
        };
      });
      // 移动端抽屉里按钮常在可视区之外，展开高亮后把「按钮 + 面板」滚进视野，
      // 否则看起来像点了没反应。注意抽屉有 88vh 高、只露出下面一截，
      // 所以可视区下边界要用视口高度收口，而不是滚动容器自身的矩形。
      const revealPanel = () => {
        if (!document.documentElement.hasAttribute('data-mp-sheet')) return;
        const scroller = panel.closest('.detail-panel');
        if (!scroller) return;
        const scrollerRect = scroller.getBoundingClientRect();
        const visibleTop = Math.max(scrollerRect.top, 0);
        const visibleBottom = Math.min(scrollerRect.bottom, window.innerHeight - 8);
        const buttonRect = button.getBoundingClientRect();
        const panelRect = panel.getBoundingClientRect();
        if (buttonRect.bottom <= visibleBottom && panelRect.bottom <= visibleBottom) return;
        // 半展开时详情区只有 270 来像素高，塞不下整块面板；把面板标题顶到可视区上部，
        // 先把「最远到站列表」露出来，需要看完整列表时把抽屉往上拖即可。
        const delta = panelRect.top - visibleTop - 4;
        if (delta > 0) scroller.scrollTop += delta;
      };
      requestAnimationFrame(revealPanel);
      setTimeout(revealPanel, 340);
    }

    button.classList.add('active');
    button.setAttribute('aria-pressed', 'true');
    const label = button.querySelector('span');
    if (label) label.textContent = '取消 1 元高亮';

    if (summary.bounds) fitReachBounds(summary.bounds);
    const free = summary.totals.freeDirections ? ` · ${summary.totals.freeDirections} 个免费方向` : '';
    setStatus(
      `1 元可达 ${summary.totals.lines} 条线路 · ${summary.totals.stops} 个站点${free}`,
      { hideAfter: 2800 });
    expandSheetForSelection();
  }

  function decorateStopPanel(stop) {
    clearReach();
    if (!YuanReachLib || !stop) return;
    const panel = document.getElementById('detail-panel');
    const actions = panel && panel.querySelector('.stop-actions');
    if (!actions || actions.querySelector('[data-yuan-reach]')) return;
    const { entries, unknown } = reachEntriesAtStop(stop);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'yuan-reach-button';
    button.dataset.yuanReach = '1';
    button.setAttribute('aria-pressed', 'false');
    const hint = entries.length
      ? `${entries.length} 个方向 · 不换乘`
      : unknown > 0 ? `${unknown} 个方向均未标注 1 元区间` : '本站暂无可用线路方向';
    button.innerHTML = `<span>高亮 1 元可达范围</span><small>${hint}</small>`;
    if (!entries.length) button.disabled = true;
    button.onclick = () => {
      if (mp.reach.active) { clearReach(); return; }
      try {
        openReach(stop, button, actions);
      } catch (error) {
        clearReach();
        setStatus(`1 元可达范围计算失败：${error.message}`, { hideAfter: 4000 });
      }
    };
    const anchor = actions.querySelector('.trip-endpoint-actions');
    if (anchor && anchor.nextSibling) actions.insertBefore(button, anchor.nextSibling);
    else actions.appendChild(button);
  }

  function installYuanReach() {
    if (!YuanReachLib) return;
    wrapGlobal('selectStop', original => function patchedSelectStopReach(stop, options) {
      const result = original.call(this, stop, options);
      try { decorateStopPanel(stop); } catch (error) { console.warn('[map-plus] 站点面板增强失败', error); }
      return result;
    });
    // 所有「离开当前选中对象」的导航都会先清空 focusLayer，
    // 在这里统一收尾：撤掉高亮图形、还原线网透明度，避免高亮残留到别的视图上。
    if (typeof focusLayer !== 'undefined' && focusLayer && typeof focusLayer.clearLayers === 'function') {
      const originalClear = focusLayer.clearLayers.bind(focusLayer);
      focusLayer.clearLayers = function patchedClearLayers() {
        const result = originalClear();
        if (mp.reach.active || mp.reach.dimmed) {
          try { clearReach(); } catch (error) { console.warn('[map-plus] 高亮清理失败', error); }
        }
        return result;
      };
    }
  }

  function restoreFromUrl() {
    if (!urlLib) return;
    const parsed = urlLib.parse(initialSearch);
    const target = {
      line: parsed.line,
      direction: parsed.direction,
      stop: parsed.stop,
      view: parsed.view ? urlLib.formatView(parsed.view) : '',
      mode: parsed.mode || state.mode
    };
    // 只有 ?mode= 也是有效状态（分享「站点检索」模式），同样需要走恢复流程。
    const hasState = Boolean(parsed.line || parsed.stop || parsed.view || parsed.mode);
    if (hasState) applySnapshot(target, { initial: true });
    else mp.url.state.view = currentView();
    mp.url.ready = true;
    // 有状态时把地址规范化（例如去掉失效的 line/stop），首访保持干净地址。
    if (hasState) {
      mp.url.lastSignature = '';
      writeUrl('replace');
    } else {
      try {
        history.replaceState({ mp: snapshot() }, '', location.href);
        mp.url.lastSignature = urlLib.signature(snapshot());
      } catch (error) { console.warn('[map-plus] 选中状态写入 URL 失败', error); }
    }
  }

  // --------------------------------------------------------- 移动端底部抽屉

  // 与 map-plus.css 中的 --mp-sheet-visible 取值保持一致（含矮屏分支），
  // 拖动结束时的吸附判定依赖这三个高度。
  function sheetMetrics() {
    const height = window.innerHeight;
    const short = height <= 520;
    return {
      peek: short ? 150 : SHEET_PEEK_PIXELS,
      half: Math.round(height * (short ? 0.62 : SHEET_HALF_RATIO)),
      full: Math.round(height * (short ? 0.92 : 0.88))
    };
  }

  function setSheet(nextState, options) {
    const install = mp.sheet.install;
    if (!install) return;
    const target = SHEET_STATES.includes(nextState) ? nextState : 'peek';
    mp.sheet.state = target;
    document.documentElement.setAttribute('data-mp-sheet', target);
    install.sidebar.style.removeProperty('transform');
    install.sidebar.classList.remove('mp-sheet-dragging');
    install.handle.setAttribute('aria-expanded', String(target !== 'peek'));
    install.handle.dataset.sheet = target;
    requestAnimationFrame(() => map.invalidateSize({ animate: false }));
    setTimeout(() => map.invalidateSize({ animate: false }), 300);
  }

  // 读取元素当前 transform 的纵向位移：拖动时要把「可见位置」换算成相对布局位置的偏移，
  // 否则会忽略 CSS 里已有的 translateY（抽屉状态高度）。
  function translateYOf(element) {
    const transform = window.getComputedStyle(element).transform;
    if (!transform || transform === 'none') return 0;
    try {
      return new DOMMatrixReadOnly(transform).m42 || 0;
    } catch (error) {
      const matched = /matrix\(([^)]+)\)/.exec(transform);
      if (!matched) return 0;
      const parts = matched[1].split(',').map(Number);
      return parts.length === 6 ? parts[5] : 0;
    }
  }

  function expandSheetForSelection() {
    if (!mp.sheet.install) return;
    if (mp.sheet.state === 'peek') setSheet('half');
  }

  function installSheet() {
    const sidebar = document.querySelector('.sidebar');
    const panel = document.getElementById('detail-panel');
    if (!sidebar || !panel) return;
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'mp-sheet-handle';
    handle.setAttribute('aria-label', '展开或收起检索与详情面板');
    handle.setAttribute('aria-expanded', 'false');
    handle.innerHTML = '<span class="mp-sheet-grip" aria-hidden="true"></span><span class="mp-sheet-title">检索与详情</span>';
    sidebar.prepend(handle);
    mp.sheet.install = { sidebar, panel, handle };

    handle.addEventListener('click', () => {
      if (mp.sheet.dragMoved) { mp.sheet.dragMoved = false; return; }
      const order = ['peek', 'half', 'full'];
      const index = order.indexOf(mp.sheet.state);
      setSheet(order[(index + 1) % order.length]);
    });

    handle.addEventListener('pointerdown', event => {
      if (!mp.sheet.media || !mp.sheet.media.matches) return;
      const rect = sidebar.getBoundingClientRect();
      mp.sheet.dragging = {
        pointerId: event.pointerId,
        startY: event.clientY,
        startTop: rect.top,
        layoutTop: rect.top - translateYOf(sidebar),
        sidebarHeight: rect.height,
        moved: false,
        lastY: event.clientY,
        lastTime: Date.now()
      };
      try { handle.setPointerCapture(event.pointerId); } catch (error) { /* 忽略 */ }
      sidebar.classList.add('mp-sheet-dragging');
    });

    handle.addEventListener('pointermove', event => {
      const drag = mp.sheet.dragging;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const delta = event.clientY - drag.startY;
      if (Math.abs(delta) > 4) drag.moved = true;
      const metrics = sheetMetrics();
      const minTop = window.innerHeight - metrics.full;
      const maxTop = window.innerHeight - metrics.peek;
      const visibleTop = Math.max(minTop, Math.min(maxTop, drag.startTop + delta));
      sidebar.style.transform = `translateY(${visibleTop - drag.layoutTop}px)`;
      drag.lastY = event.clientY;
      drag.lastTime = Date.now();
      event.preventDefault();
    });

    const finishDrag = () => {
      const drag = mp.sheet.dragging;
      if (!drag) return;
      mp.sheet.dragging = null;
      sidebar.classList.remove('mp-sheet-dragging');
      const rect = sidebar.getBoundingClientRect();
      const visible = Math.max(0, Math.min(window.innerHeight, window.innerHeight - rect.top));
      const metrics = sheetMetrics();
      const candidates = SHEET_STATES.map(name => ({ name, distance: Math.abs(metrics[name] - visible) }));
      candidates.sort((left, right) => left.distance - right.distance);
      mp.sheet.dragMoved = drag.moved;
      setSheet(candidates[0].name);
    };
    handle.addEventListener('pointerup', finishDrag);
    handle.addEventListener('pointercancel', finishDrag);
    handle.addEventListener('lostpointercapture', finishDrag);

    const media = window.matchMedia('(max-width: 760px)');
    mp.sheet.media = media;
    const sync = () => {
      if (media.matches) {
        if (!document.documentElement.hasAttribute('data-mp-sheet')) setSheet(mp.sheet.state || 'peek');
        else map.invalidateSize({ animate: false });
      } else if (document.documentElement.hasAttribute('data-mp-sheet')) {
        document.documentElement.removeAttribute('data-mp-sheet');
        sidebar.style.removeProperty('transform');
        requestAnimationFrame(() => map.invalidateSize({ animate: false }));
      }
    };
    if (media.addEventListener) media.addEventListener('change', sync);
    sync();
  }

  // --------------------------------------------------------------- 启动

  /**
   * app.js 载入完成时会先对全图做一次 fitBounds 动画（CSS 过渡，时长约 250ms），
   * Leaflet 的 map.stop() 并不会中断缩放动画。恢复地址状态必须等这次动画结束，
   * 否则动画收尾会把视野推回全图。这里轮询 Leaflet 的内部状态，并带兜底上限。
   */
  function whenMapIdle(callback) {
    const started = Date.now();
    const tick = () => {
      const busy = map._animatingZoom || map._panAnim || map._flyToFrame;
      if (!busy || Date.now() - started > 1200) { callback(); return; }
      setTimeout(tick, 60);
    };
    tick();
  }

  function whenDataReady(callback) {
    let attempts = 0;
    const tick = () => {
      if (state.routes && state.routes.length) { callback(); return; }
      attempts += 1;
      if (attempts > 600) {
        console.warn('[map-plus] 等待数据超时（约 30 秒），本轮增强全部跳过');
        return; // 约 30 秒仍无数据，放弃增强，不影响原页面提示
      }
      setTimeout(tick, 50);
    };
    tick();
  }

  function boot() {
    mp.geometry.bounds = (window.__mapIndexMeta && window.__mapIndexMeta.bounds) || null;
    installNetworkRenderer();
    installRouteGeometry();
    installClusters();
    installSearch();
    installDeepLinks();
    installYuanReach();
    installSheet();
    map.on('resize', () => { if (mp.status.node) mp.status.node.classList.remove('visible'); });

    whenDataReady(() => {
      mp.ready = true;
      if (dataLayer.source === 'fallback') {
        setStatus('线路索引不可用，已回退到完整数据（9.2 MB），首屏会明显变慢', { hideAfter: 6000 });
      }
      whenMapIdle(() => {
        restoreFromUrl();
        renderStops();
        // 首屏之后空闲时再拉概览走向，避免和主数据、站点索引抢带宽。
        const idle = window.requestIdleCallback || (fn => setTimeout(fn, 200));
        idle(() => loadOverviewGeometry());
      });
    });
  }

  window.MapPlus = {
    version: '2026-11-25',
    get ready() { return mp.ready; },
    search: query => (searchLib && mp.ready ? searchLib.search(buildSearchIndex(), query) : null),
    focusLine,
    focusStop,
    applySnapshot,
    setSheet: target => setSheet(target),
    getSheet: () => mp.sheet.state,
    // 1 元可达范围：供自动化验证与后续复用，返回最近一次高亮的汇总（无高亮时为 null）。
    getReach: () => (mp.reach.active ? mp.reach.summary : null),
    toggleReach: () => {
      const button = document.querySelector('[data-yuan-reach]');
      if (button && !button.disabled) button.click();
      return mp.reach.active;
    },
    clearReach,
    getStats: () => ({
      routes: state.routes.length,
      physicalStops: state.physicalStops.length,
      renderedStops: mp.cluster.rendered,
      clustersVisible: map.hasLayer(stopLayer),
      geometryLoaded: Boolean(mp.geometry.overview),
      fullGeometry: mp.geometry.fullLoaded,
      detailLines: mp.geometry.detail.size,
      dataSource: dataLayer.source || 'unknown'
    })
  };

  boot();
})();
