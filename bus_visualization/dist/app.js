const SHANGHAI_CENTER = [31.2304, 121.4737];
const map = L.map('map', { center: SHANGHAI_CENTER, zoom: 10, preferCanvas: true, zoomControl: false });
L.control.zoom({ position: 'bottomright' }).addTo(map);
L.tileLayer('https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=7&x={x}&y={y}&z={z}', {
  subdomains: ['1', '2', '3', '4'],
  maxZoom: 18,
  attribution: '&copy; 高德地图'
}).addTo(map);

map.createPane('networkLines');
map.getPane('networkLines').style.zIndex = 410;
map.getPane('networkLines').style.pointerEvents = 'none';
map.createPane('networkStops');
map.getPane('networkStops').style.zIndex = 430;
map.createPane('routeFocus');
map.getPane('routeFocus').style.zIndex = 450;
map.getPane('routeFocus').style.pointerEvents = 'none';
const lineRenderer = L.canvas({ padding: .5, pane: 'networkLines' });
const stopRenderer = L.canvas({ padding: .5, pane: 'networkStops' });
const focusRenderer = L.canvas({ padding: .5, pane: 'routeFocus' });
const lineLayer = L.layerGroup().addTo(map);
const stopLayer = L.layerGroup().addTo(map);
const focusLayer = L.layerGroup().addTo(map);
const state = {
  routes: [], lines: new Map(), stops: new Map(), physicalStops: [],
  physicalStopByIndexedKey: new Map(), fareIntervals: new Map(),
  routesByKey: new Map(), plannerIndex: null, tripStops: [],
  trip: {
    origin: null, destination: null, results: [], activeIndex: -1,
    // 出行方案查询参数：换乘步行上限（米）、最多换乘次数（Infinity 为不限）、排序口径。
    walkMeters: 500, maxTransfers: Infinity, rankBy: 'smart'
  },
  networkPoints: [], mode: 'line', selected: null, nearbyRadiusKm: 1
};
const palette = ['#008b83','#2677a8','#b66b15','#7456a6','#bc4969','#4d7f42'];
const geometryCache = new WeakMap();
const localApplicationHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
// 全图站点归并半径：同名、异名、双向站点，只要相距 50 米内即视为同一大站。
const PHYSICAL_MERGE_METERS = 50;

// GitHub Pages 等静态托管环境无法写入本地录入文件，因此线上只展示地图。
if (location.protocol !== 'file:' && !localApplicationHosts.has(location.hostname)) {
  document.querySelector('.editor-entry')?.remove();
}

// 高德底图和站点数据均使用 GCJ-02，可直接叠加，无需坐标转换。
function displayLatLng(stop) { return [stop.latitude, stop.longitude]; }
function routePoints(route) {
  if (typeof route.polyline === 'string' && route.polyline.trim()) {
    const roadPoints = route.polyline.split(';').map(value => {
      const [longitude, latitude] = value.split(',').map(Number);
      return Number.isFinite(latitude) && Number.isFinite(longitude) ? [latitude, longitude] : null;
    }).filter(Boolean);
    if (roadPoints.length > 1) return roadPoints;
  }
  return route.stops.filter(s => s.latitude != null && s.longitude != null).map(displayLatLng);
}

function routeGeometry(route) {
  if (geometryCache.has(route)) return geometryCache.get(route);
  const points = routePoints(route);
  let searchFrom = 0;
  const anchors = route.stops.map(stop => {
    if (stop.latitude == null || stop.longitude == null || !points.length) return searchFrom;
    let best = searchFrom, bestDistance = Infinity;
    for (let index = searchFrom; index < points.length; index += 1) {
      const latitudeDelta = points[index][0] - stop.latitude;
      const longitudeDelta = points[index][1] - stop.longitude;
      const distance = latitudeDelta * latitudeDelta + longitudeDelta * longitudeDelta;
      if (distance < bestDistance) { best = index; bestDistance = distance; }
    }
    searchFrom = best;
    return best;
  });
  const geometry = { points, anchors };
  geometryCache.set(route, geometry);
  return geometry;
}

function pointsForStopRange(route, fromIndex, toIndex) {
  const { points, anchors } = routeGeometry(route);
  if (!points.length || fromIndex < 0 || toIndex <= fromIndex) return [];
  const start = anchors[fromIndex] ?? 0;
  const end = anchors[toIndex] ?? points.length - 1;
  const result = [displayLatLng(route.stops[fromIndex]), ...points.slice(start, end + 1), displayLatLng(route.stops[toIndex])];
  return result.filter((point, index) => index === 0 || point[0] !== result[index - 1][0] || point[1] !== result[index - 1][1]);
}

function routeKey(route) { return `${route.source_line_name}|${route.amap_line_id}`; }
function stopKey(stop) { return `${stop.name}|${stop.longitude.toFixed(5)},${stop.latitude.toFixed(5)}`; }
function fareEntry(route) { return state.fareIntervals.get(routeKey(route)); }
function stopIndexInRoute(route, stop) {
  const routeStop = stop.routeStops?.get(routeKey(route)) || stop;
  const key = stopKey(routeStop);
  return route.stops.findIndex(candidate => candidate.latitude != null && candidate.longitude != null && stopKey(candidate) === key);
}
function reachableInterval(route, stop) {
  const originIndex = stopIndexInRoute(route, stop);
  if (originIndex < 0) return null;
  const entry = fareEntry(route);
  if (route.fare_type !== 'starts_at_one' || !entry) return { originIndex, farthestIndex: null, annotated: false };
  const farthestSequence = entry.stops?.[originIndex]?.farthest_sequence;
  if (!Number.isInteger(farthestSequence) || farthestSequence <= originIndex + 1) return null;
  return { originIndex, farthestIndex: farthestSequence - 1, annotated: true };
}
function overviewStopVisible(route, stopIndex) {
  const entry = fareEntry(route);
  return route.fare_type !== 'starts_at_one' || !entry || entry.visibleStopSet.has(stopIndex + 1);
}
function captureMapView() {
  const center = map.getCenter();
  return { center: [center.lat, center.lng], zoom: map.getZoom() };
}
function isMapView(value) {
  return Boolean(value && Array.isArray(value.center) && value.center.length === 2 && Number.isFinite(value.zoom));
}
function distanceBetweenStops(first, second) {
  return L.latLng(displayLatLng(first)).distanceTo(L.latLng(displayLatLng(second)));
}

function stopDisplayName(stop) {
  return stop?.isPhysicalGroup ? stop.aliases.join('／') : stop?.name || '';
}

function physicalStopFor(stop) {
  if (!stop || stop.isPhysicalGroup) return stop;
  return state.physicalStopByIndexedKey.get(stopKey(stop)) || stop;
}

function routeEntriesAtStop(stop) {
  const entries = [];
  stop.routes.forEach((route, key) => {
    entries.push({ route, routeStop: stop.routeStops?.get(key) || stop });
  });
  return entries.sort((left, right) =>
    left.route.source_line_name.localeCompare(right.route.source_line_name, 'zh-CN') ||
    left.route.direction.localeCompare(right.route.direction, 'zh-CN') ||
    left.routeStop.name.localeCompare(right.routeStop.name, 'zh-CN'));
}

function buildPhysicalStopIndex() {
  const stops = [...state.stops.values()];
  const parent = stops.map((_, index) => index);
  const rank = stops.map(() => 0);
  const find = index => {
    let root = index;
    while (parent[root] !== root) root = parent[root];
    while (parent[index] !== index) {
      const next = parent[index];
      parent[index] = root;
      index = next;
    }
    return root;
  };
  const union = (left, right) => {
    let leftRoot = find(left);
    let rightRoot = find(right);
    if (leftRoot === rightRoot) return;
    if (rank[leftRoot] < rank[rightRoot]) [leftRoot, rightRoot] = [rightRoot, leftRoot];
    parent[rightRoot] = leftRoot;
    if (rank[leftRoot] === rank[rightRoot]) rank[leftRoot] += 1;
  };

  const firstByAmapId = new Map();
  stops.forEach((stop, index) => {
    const id = String(stop.amap_stop_id || '').trim();
    if (!id) return;
    if (firstByAmapId.has(id)) union(index, firstByAmapId.get(id));
    else firstByAmapId.set(id, index);
  });

  // 约 0.001 度一个网格；只比较相邻网格，最终仍以球面距离 50 米为准。
  const cellSize = 0.001;
  const buckets = new Map();
  const bucketKey = (latitudeCell, longitudeCell) => `${latitudeCell},${longitudeCell}`;
  stops.forEach((stop, index) => {
    const latitudeCell = Math.floor(stop.latitude / cellSize);
    const longitudeCell = Math.floor(stop.longitude / cellSize);
    for (let latitudeOffset = -1; latitudeOffset <= 1; latitudeOffset += 1) {
      for (let longitudeOffset = -1; longitudeOffset <= 1; longitudeOffset += 1) {
        const candidates = buckets.get(bucketKey(latitudeCell + latitudeOffset, longitudeCell + longitudeOffset)) || [];
        candidates.forEach(candidateIndex => {
          const candidate = stops[candidateIndex];
          if (candidate.amap_stop_id === stop.amap_stop_id) return;
          if (distanceBetweenStops(stop, candidate) <= PHYSICAL_MERGE_METERS) union(index, candidateIndex);
        });
      }
    }
    const key = bucketKey(latitudeCell, longitudeCell);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(index);
  });

  const groupsByRoot = new Map();
  stops.forEach((stop, index) => {
    const root = find(index);
    if (!groupsByRoot.has(root)) {
      groupsByRoot.set(root, {
        isPhysicalGroup:true, groupId:`physical-${root}`, members:[], aliases:[], amapStopIds:[],
        routes:new Map(), overviewRoutes:new Map(), routeStops:new Map(), latitude:0, longitude:0
      });
    }
    const group = groupsByRoot.get(root);
    group.members.push(stop);
    if (!group.aliases.includes(stop.name)) group.aliases.push(stop.name);
    if (stop.amap_stop_id && !group.amapStopIds.includes(stop.amap_stop_id)) group.amapStopIds.push(stop.amap_stop_id);
    group.latitude += stop.latitude;
    group.longitude += stop.longitude;
    stop.routes.forEach((route, key) => {
      group.routes.set(key, route);
      group.routeStops.set(key, stop.routeStops?.get(key) || stop);
    });
    stop.overviewRoutes.forEach((route, key) => group.overviewRoutes.set(key, route));
  });

  state.physicalStops = [...groupsByRoot.values()].map(group => {
    group.latitude /= group.members.length;
    group.longitude /= group.members.length;
    return group;
  });
  state.physicalStopByIndexedKey.clear();
  state.physicalStops.forEach(group => {
    group.members.forEach(member => state.physicalStopByIndexedKey.set(stopKey(member), group));
  });
}

function nearbyStops(originStop, radiusMeters = 3000) {
  const originGroup = physicalStopFor(originStop);
  const originMembers = originStop.isPhysicalGroup ? originStop.members : [originStop];
  return state.physicalStops
    .filter(group => group.groupId !== originGroup.groupId)
    .map(group => ({
      stop:group,
      distance:Math.min(...originMembers.flatMap(originMember =>
        group.members.map(member => distanceBetweenStops(originMember, member))))
    }))
    .filter(item => item.distance <= radiusMeters)
    .sort((left, right) => left.distance - right.distance || stopDisplayName(left.stop).localeCompare(stopDisplayName(right.stop), 'zh-CN'));
}
function lineNamesAtStop(stop) {
  return [...new Set([...stop.routes.values()].map(route => route.source_line_name))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}
function formatDistance(distance) {
  return distance < 1000 ? `${Math.round(distance)} 米` : `${(distance / 1000).toFixed(1)} 公里`;
}
function normalizeNearbyRadius(value, fallback = state.nearbyRadiusKm) {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) return fallback;
  return Math.round(Math.min(50, Math.max(0.1, numericValue)) * 10) / 10;
}
function formatRadiusKm(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}
function colorFor(text) {
  let hash = 0;
  for (const char of text) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  return palette[Math.abs(hash) % palette.length];
}
function colorForRoute(route) {
  if (route.fare_type === 'starts_at_one') return '#c33f73';
  if (route.fare_type === 'fixed_zero') return '#d17a00';
  return colorFor(route.source_line_name);
}
function priceLabel(route) {
  if (route.fare_type === 'starts_at_one') return `1 元起步 · 最高 ${route.total_price || '未知'} 元`;
  return `${route.total_price} 元`;
}

// 数据截至日期：索引元数据记录了生成时间，展示在地图角落回答“数据多新”。
// 走向垫片未启用（回退到全量 JSON）时没有 generatedAt，返回空串维持原样。
function dataAsOfLabel(generatedAt) {
  const date = typeof generatedAt === 'string' ? generatedAt.slice(0, 10) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '';
  const [year, month, day] = date.split('-');
  return `数据截至 ${year}年${Number(month)}月${Number(day)}日`;
}

function indexData(routes) {
  state.routes = routes;
  state.routesByKey.clear();
  routes.forEach(route => {
    state.routesByKey.set(routeKey(route), route);
    if (!state.lines.has(route.source_line_name)) state.lines.set(route.source_line_name, []);
    state.lines.get(route.source_line_name).push(route);
    route.stops.forEach((stop, stopIndex) => {
      if (stop.latitude == null || stop.longitude == null) return;
      const key = stopKey(stop);
      if (!state.stops.has(key)) state.stops.set(key, { ...stop, routes: new Map(), overviewRoutes: new Map(), routeStops: new Map() });
      const indexedStop = state.stops.get(key);
      indexedStop.routes.set(routeKey(route), route);
      indexedStop.routeStops.set(routeKey(route), stop);
      if (overviewStopVisible(route, stopIndex)) indexedStop.overviewRoutes.set(routeKey(route), route);
    });
  });
  buildPhysicalStopIndex();
  state.tripStops = state.physicalStops.slice()
    .sort((left, right) => stopDisplayName(left).localeCompare(stopDisplayName(right), 'zh-CN'));
}

function drawNetwork() {
  lineLayer.clearLayers();
  stopLayer.clearLayers();
  state.networkPoints = [];
  state.routes.forEach(route => {
    const entry = fareEntry(route);
    const ranges = route.fare_type === 'starts_at_one' && entry
      ? entry.visible_runs.map(run => [run.from_sequence - 1, run.to_sequence - 1])
      : [[0, route.stops.length - 1]];
    ranges.forEach(([fromIndex, toIndex]) => {
      const points = fromIndex === 0 && toIndex === route.stops.length - 1
        ? routePoints(route) : pointsForStopRange(route, fromIndex, toIndex);
      if (points.length > 1) {
        state.networkPoints.push(...points);
        L.polyline(points, { renderer: lineRenderer, pane:'networkLines', color: colorForRoute(route), weight: route.fare_type === 'starts_at_one' ? 2.8 : 2, opacity: route.fare_type === 'starts_at_one' ? .55 : .4, interactive: false }).addTo(lineLayer);
      }
    });
  });
  state.physicalStops.forEach(stop => {
    if (!stop.overviewRoutes.size) return;
    L.circleMarker(displayLatLng(stop), {
      renderer: stopRenderer, pane:'networkStops', radius: 4.5, weight: 1, color: '#fff', fillColor: '#f4a62a', fillOpacity: .88
    }).bindTooltip(stopDisplayName(stop), { className: 'stop-tip', direction: 'top' })
      .on('click', () => selectStop(stop)).addTo(stopLayer);
  });
}

function showAll(restoreView = null) {
  state.selected = null;
  focusLayer.clearLayers();
  map.getPane('networkStops').style.pointerEvents = 'auto';
  lineLayer.setStyle?.({ opacity: .4 });
  if (isMapView(restoreView)) {
    map.setView(restoreView.center, restoreView.zoom, { animate: false });
  } else {
    const bounds = L.latLngBounds(state.networkPoints);
    if (bounds.isValid()) map.fitBounds(bounds, { padding: [28, 28] });
  }
  document.getElementById('detail-panel').innerHTML = `<div class="empty-state"><div class="empty-map">⌖</div><h2>全图展示</h2><p>当前显示全部已采集线路。放大地图并点击站点，可查看所有途经车辆。</p></div>`;
}

function bindExitButton(action = showAll) {
  const button = document.querySelector('[data-exit-focus]');
  if (button) button.onclick = action;
}

function restorePanelScroll(scrollTop) {
  if (!Number.isFinite(scrollTop)) return;
  const panel = document.getElementById('detail-panel');
  panel.scrollTop = scrollTop;
  requestAnimationFrame(() => { panel.scrollTop = scrollTop; });
}

function returnToNearby(context) {
  if (!context?.originStop) return showAll(context?.returnView);
  selectNearbyStops(context.originStop, {
    stationView: context.stationView,
    returnView: context.returnView,
    displayView: context.nearbyView,
    scrollTop: context.nearbyScrollTop,
    radiusKm: context.radiusKm
  });
}

function selectNearbyStops(originStop, options = {}) {
  const radiusKm = normalizeNearbyRadius(options.radiusKm);
  state.nearbyRadiusKm = radiusKm;
  const radiusMeters = radiusKm * 1000;
  const radiusLabel = formatRadiusKm(radiusKm);
  const returnView = isMapView(options.returnView) ? options.returnView : captureMapView();
  const stationView = isMapView(options.stationView) ? options.stationView : captureMapView();
  const nearby = nearbyStops(originStop, radiusMeters);
  const uniqueLineNames = new Set(nearby.flatMap(item => lineNamesAtStop(item.stop)));
  state.selected = { type:'nearby', value:originStop, nearby, stationView, returnView, radiusKm };
  focusLayer.clearLayers();
  const center = displayLatLng(originStop);
  const originName = stopDisplayName(originStop);
  const circle = L.circle(center, {
    renderer:focusRenderer, pane:'routeFocus', radius:radiusMeters,
    color:'#008b83', weight:2, opacity:.75, fillColor:'#008b83', fillOpacity:.07, interactive:false
  }).addTo(focusLayer);
  L.circleMarker(center, {
    renderer:focusRenderer, pane:'routeFocus', radius:9, color:'#fff', weight:3,
    fillColor:'#008b83', fillOpacity:1, interactive:false
  }).bindTooltip(`中心站：${originName}`, { className:'stop-tip' }).addTo(focusLayer);
  const nearbyMarkers = nearby.map(item => {
    const marker = L.circleMarker(displayLatLng(item.stop), {
      renderer:focusRenderer, pane:'routeFocus', radius:4, color:'#fff', weight:1,
      fillColor:'#f4a62a', fillOpacity:.92, interactive:false
    }).bindTooltip(`${stopDisplayName(item.stop)} · ${formatDistance(item.distance)}`, { className:'stop-tip', direction:'top' }).addTo(focusLayer);
    return marker;
  });
  if (isMapView(options.displayView)) {
    map.setView(options.displayView.center, options.displayView.zoom, { animate:false });
  } else {
    map.fitBounds(circle.getBounds(), { padding:[36,36] });
  }
  document.getElementById('detail-panel').innerHTML = `
    <button class="back-button" data-exit-focus aria-label="返回站点 ${escapeHtml(originName)}">← 返回 ${escapeHtml(originName)}</button>
    <div class="detail-head"><div><h2>附近站点、线路</h2><p>以 ${escapeHtml(originName)} 为中心的 ${radiusLabel} 公里范围</p></div><span class="nearby-radius">${radiusLabel} km</span></div>
    <form class="nearby-range-control" data-nearby-range-form>
      <label for="nearby-distance">查询距离</label>
      <div class="nearby-range-input"><input id="nearby-distance" name="distance" type="number" min="0.1" max="50" step="0.1" value="${radiusLabel}" inputmode="decimal" aria-label="附近站点查询距离，单位公里"><span>公里</span><button type="submit">应用</button></div>
      <small>可设置 0.1 至 50 公里</small>
    </form>
    <div class="nearby-summary"><strong>${nearby.length}</strong> 个站点 · <strong>${uniqueLineNames.size}</strong> 条线路</div>
    <div class="nearby-stop-list" aria-live="polite">${nearby.length ? nearby.map((item, index) => {
      const entries = routeEntriesAtStop(item.stop);
      const itemName = stopDisplayName(item.stop);
      return `<button type="button" class="nearby-stop-card" data-nearby-stop="${index}" aria-label="查看附近站点 ${escapeHtml(itemName)}，距离 ${formatDistance(item.distance)}">
        <span class="nearby-stop-heading"><strong>${escapeHtml(itemName)}</strong><small>${formatDistance(item.distance)}</small></span>
        <span class="nearby-route-list">${entries.map(entry => `<span class="nearby-route-row"><strong>${escapeHtml(entry.route.source_line_name)}</strong><span>${escapeHtml(entry.route.direction)}</span><small>本站名：${escapeHtml(entry.routeStop.name)}</small></span>`).join('')}</span>
      </button>`;
    }).join('') : `<p class="no-route-note">${radiusLabel}公里内没有其他已收录站点。</p>`}</div>`;
  restorePanelScroll(options.scrollTop);
  bindExitButton(() => selectStop(originStop, { displayView:stationView, returnView }));
  document.querySelector('[data-nearby-range-form]').onsubmit = event => {
    event.preventDefault();
    const requestedRadius = normalizeNearbyRadius(event.currentTarget.elements.distance.value, radiusKm);
    selectNearbyStops(originStop, { stationView, returnView, radiusKm:requestedRadius });
  };
  document.querySelectorAll('[data-nearby-stop]').forEach(button => {
    const itemIndex = Number(button.dataset.nearbyStop);
    const marker = nearbyMarkers[itemIndex];
    const highlightMarker = () => {
      marker?.setRadius(10);
      marker?.setStyle({ color:'#fff', weight:4, fillColor:'#c33f73', fillOpacity:1 });
      marker?.bringToFront();
      marker?.openTooltip();
    };
    const resetMarker = () => {
      marker?.closeTooltip();
      marker?.setRadius(4);
      marker?.setStyle({ color:'#fff', weight:1, fillColor:'#f4a62a', fillOpacity:.92 });
    };
    button.addEventListener('mouseenter', highlightMarker);
    button.addEventListener('mouseleave', resetMarker);
    button.addEventListener('focus', highlightMarker);
    button.addEventListener('blur', resetMarker);
    button.onclick = () => {
      map.stop();
      const item = nearby[itemIndex];
      if (!item) return;
      const nearbyScrollTop = document.getElementById('detail-panel').scrollTop;
      selectStop(item.stop, {
        returnView,
        backContext: { originStop, stationView, returnView, nearbyView:captureMapView(), nearbyScrollTop, radiusKm }
      });
    };
  });
}

function selectRoute(route, originStop = null, navigation = null) {
  state.selected = { type: 'route', value: route, originStop, navigation };
  focusLayer.clearLayers();
  const interval = originStop ? reachableInterval(route, originStop) : null;
  const intervalMode = Boolean(originStop && interval?.annotated);
  const entry = fareEntry(route);
  const visibleStops = intervalMode
    ? route.stops.slice(interval.originIndex, interval.farthestIndex + 1)
    : route.stops;
  // 分段票价线路只绘制已标注的一元区间，未标注路段保持空白。
  const ranges = intervalMode
    ? [[interval.originIndex, interval.farthestIndex]]
    : route.fare_type === 'starts_at_one' && entry
      ? entry.visible_runs.map(run => [run.from_sequence - 1, run.to_sequence - 1])
      : [[0, route.stops.length - 1]];
  const segments = ranges
    .map(([fromIndex, toIndex]) => fromIndex === 0 && toIndex === route.stops.length - 1
      ? routePoints(route) : pointsForStopRange(route, fromIndex, toIndex))
    .filter(points => points.length > 1);
  const points = segments.flat();
  if (points.length > 1) {
    const routeColor = colorForRoute(route);
    segments.forEach(segment => {
      L.polyline(segment, { renderer:focusRenderer, pane:'routeFocus', color: routeColor, weight: 7, opacity: .95, interactive:false }).addTo(focusLayer);
    });
    visibleStops.filter(s => s.latitude != null).forEach((s, i) => {
      L.circleMarker(displayLatLng(s), { renderer:focusRenderer, pane:'routeFocus', radius: i === 0 || i === visibleStops.length - 1 ? 6 : 4, color:routeColor, weight:2, fillColor:'#fff', fillOpacity:1, interactive:false })
        .bindTooltip(`${s.sequence}. ${s.name}`, { className:'stop-tip' }).addTo(focusLayer);
    });
    map.fitBounds(L.latLngBounds(points), { padding:[45,45] });
  }
  const returnStop = navigation?.returnStop || originStop;
  const returnStopName = stopDisplayName(returnStop);
  const backLabel = originStop ? `← 返回 ${escapeHtml(returnStopName)}` : '← 返回全图';
  const backAria = originStop ? `返回站点 ${escapeHtml(returnStopName)}` : '退出当前线路';
  const intervalDescription = intervalMode
    ? `<p class="interval-note">本站 1 元可达：${escapeHtml(visibleStops[0].name)} → ${escapeHtml(visibleStops[visibleStops.length - 1].name)}</p>`
    : '';
  document.getElementById('detail-panel').innerHTML = `
    <button class="back-button" data-exit-focus aria-label="${backAria}">${backLabel}</button>
    <div class="detail-head"><div><h2>${escapeHtml(route.source_line_name)}</h2><p>${escapeHtml(route.direction)}</p>${intervalDescription}</div><span class="price-tag ${route.fare_type === 'starts_at_one' ? 'variable' : ''}">${escapeHtml(priceLabel(route))}</span></div>
    <ol class="route-list">${visibleStops.map(s => `<li class="route-stop"><button type="button" class="route-stop-button" data-route-stop-index="${s.sequence - 1}" aria-label="查看站点 ${escapeHtml(s.name)}"><span class="route-stop-dot" aria-hidden="true"></span><span class="stop-number">${s.sequence}</span><span class="stop-name">${escapeHtml(s.name)}</span></button></li>`).join('')}</ol>`;
  bindExitButton(originStop
    ? () => selectStop(returnStop, { displayView:navigation?.stationView, returnView:navigation?.returnView, backContext:navigation?.backContext, scrollTop:navigation?.stationScrollTop })
    : showAll);
  document.querySelectorAll('[data-route-stop-index]').forEach(button => {
    button.onclick = () => {
      const routeStop = route.stops[Number(button.dataset.routeStopIndex)];
      if (!routeStop || routeStop.latitude == null || routeStop.longitude == null) return;
      const indexedStop = state.stops.get(stopKey(routeStop));
      if (indexedStop) selectStop(indexedStop);
    };
  });
}

function selectLine(name) {
  const routes = state.lines.get(name) || [];
  if (routes.length === 1) return selectRoute(routes[0]);
  focusLayer.clearLayers();
  document.getElementById('detail-panel').innerHTML = `
    <button class="back-button" data-exit-focus aria-label="退出当前线路">← 返回全图</button>
    <div class="detail-head"><div><h2>${escapeHtml(name)}</h2><p>${routes.length} 个运行方向</p></div></div>
    <div class="route-chip-list">${routes.map((r,i) => `<button class="route-chip" data-route-index="${i}">${escapeHtml(r.direction)}</button>`).join('')}</div>`;
  bindExitButton();
  document.querySelectorAll('[data-route-index]').forEach(btn => btn.onclick = () => selectRoute(routes[Number(btn.dataset.routeIndex)]));
}

function selectStop(stop, options = {}) {
  const returnView = isMapView(options.returnView) ? options.returnView : captureMapView();
  const backContext = options.backContext || null;
  state.selected = { type:'stop', value:stop, returnView, backContext };
  focusLayer.clearLayers();
  L.circleMarker(displayLatLng(stop), { renderer:focusRenderer, pane:'routeFocus', radius:10, color:'#fff', weight:3, fillColor:'#f4a62a', fillOpacity:1, interactive:false }).addTo(focusLayer);
  if (isMapView(options.displayView)) {
    map.setView(options.displayView.center, options.displayView.zoom, { animate:false });
  } else {
    map.flyTo(displayLatLng(stop), Math.max(map.getZoom(), 15), { duration:.6 });
  }
  const stopName = stopDisplayName(stop);
  const allEntries = routeEntriesAtStop(stop).map(entry => ({ ...entry, interval:reachableInterval(entry.route, entry.routeStop) }));
  // 出行查询不限制换乘次数但每段限 1 元以内，因此列出全部经过线路，1 元区间只作为可选的高亮信息。
  const entries = allEntries;
  const availableCount = entries.filter(entry => entry.interval).length;
  const backLabel = backContext ? '← 返回附近站点' : '← 返回全图';
  const backAria = backContext ? '返回附近站点列表' : '退出当前站点';
  document.getElementById('detail-panel').innerHTML = `
    <button class="back-button" data-exit-focus aria-label="${backAria}">${backLabel}</button>
    <div class="detail-head"><div><h2>${escapeHtml(stopName)}</h2><p>${entries.length} 个线路方向经过此位置${stop.isPhysicalGroup && availableCount !== entries.length ? ` · ${availableCount} 个可从本站查看1元区间` : ''}</p></div></div>
    <div class="stop-actions">
      <div class="trip-endpoint-actions">
        <button type="button" class="endpoint-button" data-trip-endpoint="origin">设为出行起点</button>
        <button type="button" class="endpoint-button" data-trip-endpoint="destination">设为出行终点</button>
      </div>
      <button type="button" class="nearby-button" data-show-nearby><span>附近站点、线路</span><small>当前 ${formatRadiusKm(state.nearbyRadiusKm)} 公里，可调整</small></button>
    </div>
    <div class="route-chip-list">${entries.length ? entries.map((entry, index) => `<button class="route-chip stop-route-chip" data-stop-route="${index}">
      <span>${escapeHtml(entry.route.source_line_name)} · ${escapeHtml(entry.route.direction)}</span>
      ${stop.isPhysicalGroup ? `<small>原始站名：${escapeHtml(entry.routeStop.name)}${entry.interval ? '' : ' · 本站无已标注1元区间'}</small>` : ''}
    </button>`).join('') : '<p class="no-route-note">本站暂无已收录的线路方向。</p>'}</div>`;
  restorePanelScroll(options.scrollTop);
  bindExitButton(backContext ? () => returnToNearby(backContext) : () => showAll(returnView));
  document.querySelector('[data-show-nearby]').onclick = () => {
    map.stop();
    selectNearbyStops(stop, { stationView:captureMapView(), returnView });
  };
  document.querySelectorAll('[data-trip-endpoint]').forEach(button => {
    button.onclick = () => useStopAsTripEndpoint(button.dataset.tripEndpoint, stop);
  });
  document.querySelectorAll('[data-stop-route]').forEach(btn => btn.onclick = () => {
    map.stop();
    const entry = entries[Number(btn.dataset.stopRoute)];
    selectRoute(entry.route, entry.routeStop,
      { returnStop:stop, stationView:captureMapView(), stationScrollTop:document.getElementById('detail-panel').scrollTop, returnView, backContext });
  });
}

function tripStopLabel(stop) { return stopDisplayName(stop); }

function tripMatches(value) {
  const query = value.trim().toLowerCase();
  if (!query) return [];
  return state.tripStops
    .filter(stop => tripStopLabel(stop).toLowerCase().includes(query))
    .slice(0, 20);
}

function renderTripSuggestions(which, value) {
  const box = document.getElementById(`trip-${which}-suggestions`);
  if (!box) return;
  const stops = tripMatches(value);
  box.innerHTML = stops.length
    ? stops.map((stop, index) => `<button type="button" class="trip-suggestion" role="option" data-trip-stop="${index}">
        <strong>${escapeHtml(tripStopLabel(stop))}</strong><small>${stop.routes.size} 个方向</small>
      </button>`).join('')
    : (value.trim() ? '<div class="trip-suggestion"><small>没有找到匹配站点</small></div>' : '');
  box.classList.toggle('visible', Boolean(value.trim()));
  document.getElementById(`trip-${which}`)?.setAttribute('aria-expanded', String(Boolean(value.trim())));
  box.querySelectorAll('[data-trip-stop]').forEach(button => {
    button.onclick = () => chooseTripStop(which, stops[Number(button.dataset.tripStop)]);
  });
}

function chooseTripStop(which, stop) {
  if (!stop) return;
  state.trip[which] = stop;
  const input = document.getElementById(`trip-${which}`);
  input.value = tripStopLabel(stop);
  input.dataset.groupId = stop.groupId;
  document.getElementById(`trip-${which}-suggestions`).classList.remove('visible');
}

// 每段乘车都限制在 1 元（或免费）以内，总价再按换乘优惠每次减 1 元。
function formatLegFare(fare) {
  return fare === 0 ? '免费' : `${fare} 元`;
}

function formatTripTotalFare(totalFare) {
  return totalFare === 0 ? '全程 0 元' : `全程 ${totalFare} 元`;
}

function tripItineraryLabel(itinerary) {
  return itinerary.legs.length > 1 ? `换乘 ${itinerary.legs.length - 1} 次` : '直达';
}

function tripQuerySummary() {
  const transfers = !Number.isFinite(state.trip.maxTransfers) ? '换乘不限'
    : state.trip.maxTransfers === 0 ? '不换乘' : `最多换乘 ${state.trip.maxTransfers} 次`;
  return `每段 1 元以内 · ${transfers} · 换乘步行 ≤ ${state.trip.walkMeters} 米 · 已隐藏同走廊换乘等冗余方案`;
}

// 方案步骤：乘车与步行按顺序交错，同站换乘按 0 米步行统一处理。
function itinerarySteps(itinerary) {
  const transfers = itinerary.walks.filter(walk => walk.kind === 'transfer');
  const originWalk = itinerary.walks.find(walk => walk.kind === 'origin');
  const endWalk = itinerary.walks.find(walk => walk.kind === 'destination');
  const steps = [];
  if (originWalk) steps.push({ type: 'walk', walk: originWalk });
  itinerary.legs.forEach((leg, index) => {
    // 换乘步行记录发生在“下车之后、上下一段车之前”，因此要排在对应乘车段前面。
    const transfer = index > 0 ? transfers[index - 1] : null;
    if (transfer) steps.push({ type: 'walk', walk: transfer });
    steps.push({ type: 'ride', leg });
  });
  if (endWalk) steps.push({ type: 'walk', walk: endWalk });
  return steps;
}

function walkStepLabel(walk) {
  const escape = name => escapeHtml(name || '');
  if (walk.kind === 'transfer' && walk.sameStation) {
    return `同站换乘：${escape(walk.fromName)} → ${escape(walk.toName)}`;
  }
  const endpointName = name => name || (walk.kind === 'origin'
    ? tripStopLabel(state.trip.origin) : tripStopLabel(state.trip.destination));
  const prefix = walk.kind === 'transfer' ? '换乘步行' : '步行';
  const crossStreet = walk.kind === 'transfer' && walk.opposite ? '（对向站台，需过街）' : '';
  return `${prefix} ${Math.round(walk.meters)} 米${crossStreet}：${escape(endpointName(walk.fromName))} → ${escape(endpointName(walk.toName))}`;
}

function itineraryBadgeMarkup(itinerary) {
  const badges = [];
  if (itinerary.shortest) badges.push('<span class="itinerary-badge distance">里程较短</span>');
  if (itinerary.fewestStops) badges.push('<span class="itinerary-badge stops">站数较少</span>');
  return badges.length ? `<span class="itinerary-badges">${badges.join('')}</span>` : '';
}

// 同一条走廊上还有别的车时，在方案上标出来，别让用户以为只有一班。
function itineraryCorridorNote(itinerary) {
  const names = [];
  itinerary.legs.forEach(leg => {
    (leg.alternatives || []).forEach(alternative => {
      if (alternative.routeKey === leg.routeKey) return;
      if (names.includes(alternative.lineName)) return;
      names.push(alternative.lineName);
    });
  });
  if (!names.length) return '';
  return `<span class="itinerary-corridor-note">同路可选：${escapeHtml(names.join('、'))}</span>`;
}

function itineraryStepMarkup(itinerary, tag) {
  return itinerarySteps(itinerary).map(step => step.type === 'ride'
    ? `<${tag} class="itinerary-leg"><strong>${escapeHtml(step.leg.lineName)} · ${escapeHtml(step.leg.direction)}</strong>
        <span>${escapeHtml(step.leg.fromStopName)} → ${escapeHtml(step.leg.toStopName)}</span>
        <small>${formatLegFare(step.leg.fare)} · ${step.leg.stopCount} 站 · ${formatDistance(step.leg.rideMeters)}</small></${tag}>`
    : `<${tag} class="itinerary-walk">${walkStepLabel(step.walk)}</${tag}>`).join('');
}

// 方案详情上方的线路下拉：同一段路还有别的车可以坐，切换后重算并重绘地图。
function itineraryVariantSelector(itinerary, itineraryIndex) {
  const rows = [];
  itinerary.legs.forEach((leg, legIndex) => {
    const alternatives = leg.alternatives || [];
    if (alternatives.length < 2) return;
    const options = alternatives.map((alternative, optionIndex) => {
      const selected = alternative.routeKey === leg.routeKey && alternative.fromSequence === leg.fromSequence;
      return `<option value="${legIndex}:${optionIndex}"${selected ? ' selected' : ''}>${escapeHtml(alternative.lineName)} · ${escapeHtml(alternative.direction)} · ${alternative.stopCount} 站${alternative.fare === 0 ? '（免费）' : ''}</option>`;
    }).join('');
    rows.push(`<label class="itinerary-variant-row"><span>第 ${legIndex + 1} 段可选线路</span>
      <select data-variant-target="${itineraryIndex}" data-leg="${legIndex}">${options}</select></label>`);
  });
  if (!rows.length) return '';
  return `<div class="itinerary-variants">${rows.join('')}
    <small class="itinerary-variant-hint">同一条路上有多班车，走向相同、上下车站一致，可在此切换。</small></div>`;
}

function renderTripMessage(text, subtitle = '选择起点和终点后查询') {
  document.getElementById('detail-panel').innerHTML = `
    <div class="detail-head"><div><h2>出行方案</h2><p>${escapeHtml(subtitle)}</p></div></div>
    <p class="no-route-note">${escapeHtml(text)}</p>`;
}

function renderTripResults() {
  const { origin, destination, results } = state.trip;
  if (!origin || !destination) {
    renderTripMessage('请先选定起点和终点：可以在这里输入站名，也可以在地图上点开后用“设为起点 / 设为终点”。');
    return;
  }
  const head = `
    <div class="detail-head">
      <div><h2>出行方案</h2><p>${escapeHtml(tripStopLabel(origin))} → ${escapeHtml(tripStopLabel(destination))}</p>
        <p class="trip-condition">${escapeHtml(tripQuerySummary())}</p></div>
    </div>`;
  if (!results.length) {
    document.getElementById('detail-panel').innerHTML = `${head}
      <p class="no-route-note">没有查到 1 元联程方案。查询只使用固定 1 元或 0 元线路，以及已标注 1 元区间的分段计价线路，
        未标注区间的线路暂不参与；可以放宽“换乘步行”上限或增加“最多换乘”次数再试。</p>`;
    return;
  }
  const cards = results.map((itinerary, index) => `
    <button type="button" class="itinerary-card" data-itinerary="${index}">
      <span class="itinerary-head"><strong>${tripItineraryLabel(itinerary)}</strong>${itineraryBadgeMarkup(itinerary)}
        <span class="itinerary-fare ${itinerary.totalFare === 0 ? 'free' : ''}">${formatTripTotalFare(itinerary.totalFare)}</span></span>
      <span class="itinerary-summary">全程 ${formatDistance(itinerary.travelMeters)} · ${itinerary.stopCount} 站` +
      `${itinerary.walkMeters > 0 ? ` · 步行 ${formatDistance(itinerary.walkMeters)}` : ''}</span>
      ${itineraryCorridorNote(itinerary)}
      ${itineraryStepMarkup(itinerary, 'span')}
    </button>`).join('');
  document.getElementById('detail-panel').innerHTML = `${head}<div class="itinerary-list">${cards}</div>`;
  document.querySelectorAll('[data-itinerary]').forEach(button => {
    button.onclick = () => selectItinerary(Number(button.dataset.itinerary));
  });
}

let tripQueryToken = 0;

function runTripQuery() {
  const { origin, destination } = state.trip;
  if (!origin || !destination) {
    renderTripMessage('请先选定起点和终点。');
    return;
  }
  if (origin.groupId === destination.groupId) {
    renderTripMessage('起点和终点是同一个大站，无需乘车。');
    return;
  }
  if (!state.plannerIndex || !window.TransitPlanner) {
    renderTripMessage('出行查询数据尚未就绪，请稍后重试。');
    return;
  }
  tripQueryToken += 1;
  const token = tripQueryToken;
  focusLayer.clearLayers();
  state.trip.results = [];
  state.trip.activeIndex = -1;
  state.selected = { type: 'trip' };
  renderTripMessage('正在查询出行方案…', '按当前筛选条件搜索');
  setTimeout(() => {
    if (token !== tripQueryToken || state.trip.origin !== origin || state.trip.destination !== destination) return;
    try {
      state.trip.results = TransitPlanner.findItineraries(state.plannerIndex, origin.groupId, destination.groupId, {
        walkMeters: state.trip.walkMeters,
        maxTransfers: state.trip.maxTransfers,
        rankBy: state.trip.rankBy,
        limit: 10
      });
    } catch (error) {
      // 规划器抛错不能让面板永久卡在“正在查询…”。
      console.error('出行方案查询失败', error);
      renderTripMessage(`出行方案查询失败：${error && error.message ? error.message : error}`, '可调整起终点或换乘设置后重试');
      return;
    }
    state.trip.activeIndex = -1;
    state.selected = { type: 'trip' };
    renderTripResults();
  }, 0);
}

function selectItinerary(index) {
  const itinerary = state.trip.results[index];
  if (!itinerary) return;
  state.trip.activeIndex = index;
  state.selected = { type: 'itinerary', value: index };
  renderItineraryDetail(itinerary, index);
}

// 画出行方案：乘车段用彩色粗线，步行段用虚线。
function drawItineraryFocus(itinerary) {
  focusLayer.clearLayers();
  const boundsPoints = [];
  // 步行段用虚线连接两个不同站点，换乘不再要求必须是同一个站。
  itinerary.walks.forEach(walk => {
    if (!walk.fromCoordinate || !walk.toCoordinate) return;
    L.polyline([walk.fromCoordinate, walk.toCoordinate], {
      renderer: focusRenderer, pane: 'routeFocus', color: '#8a5a00', weight: 3, dashArray: '5 7', opacity: .9, interactive: false
    }).addTo(focusLayer);
    boundsPoints.push(walk.fromCoordinate, walk.toCoordinate);
  });
  itinerary.legs.forEach(leg => {
    const route = state.routesByKey.get(leg.routeKey);
    if (!route) return;
    const fromIndex = leg.fromSequence - 1;
    const toIndex = leg.toSequence - 1;
    const segment = pointsForStopRange(route, fromIndex, toIndex);
    if (segment.length > 1) {
      boundsPoints.push(...segment);
      L.polyline(segment, { renderer:focusRenderer, pane:'routeFocus', color: colorForRoute(route),
        weight: 7, opacity: .95, interactive: false }).addTo(focusLayer);
    }
    const fromStop = route.stops[fromIndex];
    const toStop = route.stops[toIndex];
    L.circleMarker(displayLatLng(fromStop), { renderer:focusRenderer, pane:'routeFocus', radius: 6,
      color:'#fff', weight:2, fillColor:'#008b83', fillOpacity:1, interactive:false })
      .bindTooltip(`上车站：${fromStop.name}`, { className:'stop-tip' }).addTo(focusLayer);
    L.circleMarker(displayLatLng(toStop), { renderer:focusRenderer, pane:'routeFocus', radius: 6,
      color:'#fff', weight:2, fillColor:'#008b83', fillOpacity:1, interactive:false })
      .bindTooltip(`下车站：${toStop.name}`, { className:'stop-tip' }).addTo(focusLayer);
  });
  itinerary.walks.filter(walk => walk.kind === 'transfer' && walk.toCoordinate).forEach(walk => {
    L.circleMarker(walk.toCoordinate, { renderer:focusRenderer, pane:'routeFocus', radius: 9,
      color:'#fff', weight:3, fillColor:'#c33f73', fillOpacity:1, interactive:false })
      .bindTooltip(`换乘：${walk.fromName} → ${walk.toName}（${Math.round(walk.meters)} 米${walk.opposite ? '，需过街' : ''}）`, { className:'stop-tip' }).addTo(focusLayer);
  });
  if (boundsPoints.length > 1) map.fitBounds(L.latLngBounds(boundsPoints), { padding: [45, 45] });
}

// 方案详情面板：上方是线路下拉，下面是步骤。
function renderItineraryDetail(itinerary, index) {
  drawItineraryFocus(itinerary);
  document.getElementById('detail-panel').innerHTML = `
    <button class="back-button" data-exit-focus aria-label="返回出行方案列表">← 返回方案列表</button>
    <div class="detail-head"><div><h2>${escapeHtml(tripStopLabel(state.trip.origin))} → ${escapeHtml(tripStopLabel(state.trip.destination))}</h2>
      <p>${tripItineraryLabel(itinerary)} · 全程 ${formatDistance(itinerary.travelMeters)} · ${itinerary.stopCount} 站</p></div>
      <span class="price-tag">${formatTripTotalFare(itinerary.totalFare)}</span></div>
    ${itineraryVariantSelector(itinerary, index)}
    <p class="fare-note">每段都在 1 元区间内，按每次换乘减 1 元计算，全程实付 ${itinerary.totalFare} 元。</p>
    <div class="itinerary-list">${itineraryStepMarkup(itinerary, 'div')}</div>`;
  document.querySelectorAll('[data-variant-target]').forEach(select => {
    select.onchange = event => {
      const targetIndex = Number(event.target.dataset.variantTarget);
      const legIndex = Number(event.target.dataset.leg);
      const optionIndex = Number(event.target.value.split(':')[1]);
      swapItineraryLeg(targetIndex, legIndex, optionIndex);
    };
  });
  bindExitButton(renderTripResults);
}

// 切换某一段的线路：重算整条方案并重绘地图。
function swapItineraryLeg(index, legIndex, optionIndex) {
  const current = state.trip.results[index];
  if (!current || !window.TransitPlanner?.swapLegAlternative) return;
  const updated = TransitPlanner.swapLegAlternative(state.plannerIndex, current, legIndex, optionIndex);
  if (!updated || updated === current) return;
  state.trip.results[index] = updated;
  renderItineraryDetail(updated, index);
}

function search(value) {
  const query = value.trim().toLowerCase();
  const box = document.getElementById('search-results');
  if (!query) { box.classList.remove('visible'); box.innerHTML=''; return; }
  let results;
  if (state.mode === 'line') {
    results = [...state.lines.entries()].filter(([name]) => name.toLowerCase().includes(query)).slice(0,30)
      .map(([name,routes]) => ({ label:name, meta:`${routes.length} 个方向`, action:() => selectLine(name) }));
  } else {
    results = [...state.stops.values()].filter(stop => stop.name.toLowerCase().includes(query)).slice(0,30)
      .map(stop => ({ label:stop.name, meta:`${stop.routes.size} 个方向`, action:() => selectStop(stop) }));
  }
  box.innerHTML = results.length ? results.map((r,i) => `<button class="result-item" data-result="${i}"><strong>${escapeHtml(r.label)}</strong><small>${r.meta}</small></button>`).join('') : `<div class="result-item"><small>没有找到匹配结果</small></div>`;
  box.classList.add('visible');
  box.querySelectorAll('[data-result]').forEach(btn => btn.onclick = () => { results[Number(btn.dataset.result)].action(); box.classList.remove('visible'); });
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[char]));
}

function registerWebMcpTools() {
  const context = document.modelContext;
  if (!context?.registerTool) return;
  const register = tool => Promise.resolve(context.registerTool(tool)).catch(() => {});
  register({
    name: 'search_transit', title: '搜索公交线路或站点',
    description: '按名称搜索当前地图中的公交线路或站点，并返回最多20条匹配结果。',
    inputSchema: { type:'object', properties:{ type:{ enum:['line','stop'] }, query:{ type:'string', minLength:1 } }, required:['type','query'], additionalProperties:false },
    annotations: { readOnlyHint:true, untrustedContentHint:false },
    execute(input) {
      if (!input || !['line','stop'].includes(input.type) || typeof input.query !== 'string' || !input.query.trim()) throw new Error('需要有效的 type 和 query');
      const q=input.query.trim().toLowerCase();
      if (input.type==='line') return { results:[...state.lines.keys()].filter(x=>x.toLowerCase().includes(q)).slice(0,20) };
      return { results:[...new Set([...state.stops.values()].filter(x=>x.name.toLowerCase().includes(q)).map(x=>x.name))].slice(0,20) };
    }
  });
  register({
    name: 'show_transit_line', title: '在地图上显示公交线路',
    description: '在地图上选中一条线路，并显示其可用方向或完整站点。',
    inputSchema: { type:'object', properties:{ lineName:{ type:'string', minLength:1 } }, required:['lineName'], additionalProperties:false },
    annotations: { readOnlyHint:false, untrustedContentHint:false },
    execute(input) {
      if (!input || typeof input.lineName !== 'string' || !state.lines.has(input.lineName)) throw new Error('线路不存在');
      selectLine(input.lineName);
      return { selectedLine:input.lineName, directions:state.lines.get(input.lineName).length };
    }
  });
}

function setSearchMode(mode, options = {}) {
  state.mode = mode;
  document.querySelectorAll('.mode-tab').forEach(tab => {
    const active = tab.dataset.mode === mode;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  });
  const tripMode = mode === 'trip';
  document.querySelector('[data-regular-search]').hidden = tripMode;
  document.getElementById('trip-form').hidden = !tripMode;
  document.getElementById('search-results').classList.remove('visible');
  const input = document.getElementById('search-input');
  if (tripMode) {
    if (!options.keepFocus) document.getElementById('trip-origin').focus();
    renderTripResults();
  } else {
    input.placeholder = mode === 'line' ? '输入线路名称，如 1845路' : '输入站点名称';
    input.setAttribute('aria-label', mode === 'line' ? '搜索线路' : '搜索站点');
    search(input.value);
  }
}

// 站点详情里的“设为出行起点/终点”：切到出行页并填好该站，两端齐全就直接查询。
function useStopAsTripEndpoint(which, stop) {
  const endpoint = physicalStopFor(stop) || stop;
  setSearchMode('trip', { keepFocus: true });
  chooseTripStop(which, endpoint);
  if (state.trip.origin && state.trip.destination) {
    runTripQuery();
  } else {
    renderTripResults();
  }
}

document.querySelectorAll('.mode-tab').forEach(tab => { tab.onclick = () => setSearchMode(tab.dataset.mode); });
document.getElementById('search-input').addEventListener('input', e => search(e.target.value));
document.getElementById('search-input').addEventListener('keydown', e => { if (e.key === 'Escape') { e.target.value=''; search(''); } });
document.querySelectorAll('#trip-origin, #trip-destination').forEach(input => {
  const which = input.id === 'trip-origin' ? 'origin' : 'destination';
  input.addEventListener('input', () => {
    state.trip[which] = null;
    delete input.dataset.groupId;
    renderTripSuggestions(which, input.value);
  });
  input.addEventListener('focus', () => {
    if (input.value.trim()) renderTripSuggestions(which, input.value);
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      // 只清空当前输入框；不能让事件冒泡到 document 的全局 ESC，
      // 否则用户清空输入的意图会被“退出当前选中对象”的导航劫持。
      event.stopPropagation();
      input.value = '';
      state.trip[which] = null;
      renderTripSuggestions(which, '');
      return;
    }
    if (event.key === 'Enter') {
      const box = document.getElementById(`trip-${which}-suggestions`);
      const option = box?.querySelector('[data-trip-stop]');
      if (box?.classList.contains('visible') && option) {
        event.preventDefault();
        option.click();
      }
    }
  });
});
document.getElementById('trip-form').addEventListener('submit', event => {
  event.preventDefault();
  runTripQuery();
});
document.getElementById('trip-walk').addEventListener('change', event => {
  state.trip.walkMeters = Number(event.target.value) || 500;
  if (state.trip.origin && state.trip.destination) runTripQuery();
});
document.getElementById('trip-transfers').addEventListener('change', event => {
  const raw = event.target.value;
  state.trip.maxTransfers = raw === 'unlimited' ? Infinity : Math.max(0, Number(raw) || 0);
  if (state.trip.origin && state.trip.destination) runTripQuery();
});
document.querySelectorAll('.trip-rank').forEach(button => {
  button.onclick = () => {
    state.trip.rankBy = button.dataset.rank;
    document.querySelectorAll('.trip-rank').forEach(other => {
      const active = other === button;
      other.classList.toggle('active', active);
      other.setAttribute('aria-pressed', String(active));
    });
    if (state.trip.origin && state.trip.destination) runTripQuery();
  };
});
document.addEventListener('click', event => {
  if (!event.target.closest('.trip-field')) {
    document.querySelectorAll('.trip-suggestions').forEach(box => box.classList.remove('visible'));
  }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && state.selected && e.target.id !== 'search-input') {
    const originStop = state.selected.type === 'route' ? state.selected.originStop : null;
    if (state.selected.type === 'itinerary') {
      renderTripResults();
    } else if (state.selected.type === 'trip') {
      showAll();
    } else if (originStop) {
      const navigation = state.selected.navigation;
      selectStop(navigation?.returnStop || originStop, { displayView:navigation?.stationView, returnView:navigation?.returnView, backContext:navigation?.backContext, scrollTop:navigation?.stationScrollTop });
    } else if (state.selected.type === 'nearby') {
      selectStop(state.selected.value, { displayView:state.selected.stationView, returnView:state.selected.returnView });
    } else if (state.selected.type === 'stop') {
      state.selected.backContext ? returnToNearby(state.selected.backContext) : showAll(state.selected.returnView);
    } else {
      showAll();
    }
  }
});
document.getElementById('show-all').onclick = showAll;
document.getElementById('toggle-stops').onclick = e => { const active=!map.hasLayer(stopLayer); active ? stopLayer.addTo(map) : map.removeLayer(stopLayer); e.currentTarget.classList.toggle('active',active); e.currentTarget.setAttribute('aria-pressed',active); };
document.getElementById('toggle-lines').onclick = e => { const active=!map.hasLayer(lineLayer); active ? lineLayer.addTo(map) : map.removeLayer(lineLayer); e.currentTarget.classList.toggle('active',active); e.currentTarget.setAttribute('aria-pressed',active); };

// 数据版本：?data=<v> 可手工指定用于强制刷新；默认不带版本参数，交给 HTTP
// 协商缓存（cache: 'no-cache'）接管——数据未变时浏览器用 304 复用本地副本，
// 数据更新后 ETag 变化自动拉新。此前默认 Date.now() + no-store，每次访问都
// 全量重下约 7.8MB（index + 区间 + 概览走向 + 全量走向），HTTP 缓存完全失效。
const dataVersion = new URLSearchParams(window.location.search).get('data') || '';
const dataQuery = dataVersion ? `?v=${encodeURIComponent(dataVersion)}` : '';
Promise.all([
  fetch(`./data/eligible_routes.json${dataQuery}`, { cache: 'no-cache' })
    .then(response => { if (!response.ok) throw new Error(`线路数据 HTTP ${response.status}`); return response.json(); }),
  fetch(`./data/fare_intervals.json${dataQuery}`, { cache: 'no-cache' })
    .then(response => { if (!response.ok) throw new Error(`区间数据 HTTP ${response.status}`); return response.json(); })
])
  .then(([routes, intervalPayload]) => {
    (intervalPayload.directions || []).forEach(entry => {
      entry.visibleStopSet = new Set(entry.visible_stop_sequences || []);
      state.fareIntervals.set(entry.route_key, entry);
    });
    indexData(routes); drawNetwork();
    state.plannerIndex = window.TransitPlanner?.buildIndex(
      routes, state.fareIntervals,
      stop => state.physicalStopByIndexedKey.get(stopKey(stop))?.groupId || null
    ) || null;
    // 换乘步行上限的默认值以查询模块常量为准，避免两处数字各改各的。
    const defaultWalkMeters = window.TransitPlanner?.DEFAULT_TRANSFER_WALK_METERS;
    const walkSelect = document.getElementById('trip-walk');
    if (defaultWalkMeters && [...walkSelect.options].some(option => Number(option.value) === defaultWalkMeters)) {
      walkSelect.value = String(defaultWalkMeters);
      state.trip.walkMeters = defaultWalkMeters;
    }
    document.getElementById('route-count').textContent = routes.length.toLocaleString('zh-CN');
    document.getElementById('line-count').textContent = state.lines.size.toLocaleString('zh-CN');
    document.getElementById('stop-count').textContent = state.physicalStops.length.toLocaleString('zh-CN');
    const asOf = dataAsOfLabel(window.__mapIndexMeta && window.__mapIndexMeta.generatedAt);
    const mapNote = document.querySelector('.map-note');
    if (mapNote) {
      if (asOf) mapNote.textContent = asOf;
      mapNote.hidden = !asOf;
    }
    document.getElementById('loading').classList.add('hidden');
    showAll();
    registerWebMcpTools();
  })
  .catch(error => {
    // 加载失败给出可点击的重试入口，不再只是换一行文案卡死。
    const loading = document.getElementById('loading');
    loading.classList.remove('hidden');
    loading.innerHTML = `<div><strong>数据载入失败</strong><small>${escapeHtml(error.message)}</small></div><button type="button" class="tool-button" id="reload-data">重试</button>`;
    document.getElementById('reload-data').onclick = () => location.reload();
  });
