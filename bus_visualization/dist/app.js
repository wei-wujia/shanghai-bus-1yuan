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

function indexData(routes) {
  state.routes = routes;
  routes.forEach(route => {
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
        L.polyline(points, { renderer: lineRenderer, pane:'networkLines', color: colorForRoute(route), weight: route.fare_type === 'starts_at_one' ? 2.8 : 2, opacity: route.fare_type === 'starts_at_one' ? .55 : .28, interactive: false }).addTo(lineLayer);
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
  lineLayer.setStyle?.({ opacity: .28 });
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
  const entries = stop.isPhysicalGroup ? allEntries : allEntries.filter(entry => entry.interval);
  const availableCount = entries.filter(entry => entry.interval).length;
  const backLabel = backContext ? '← 返回附近站点' : '← 返回全图';
  const backAria = backContext ? '返回附近站点列表' : '退出当前站点';
  document.getElementById('detail-panel').innerHTML = `
    <button class="back-button" data-exit-focus aria-label="${backAria}">${backLabel}</button>
    <div class="detail-head"><div><h2>${escapeHtml(stopName)}</h2><p>${entries.length} 个线路方向经过此位置${stop.isPhysicalGroup && availableCount !== entries.length ? ` · ${availableCount} 个可从本站查看1元区间` : ''}</p></div></div>
    <div class="stop-actions"><button type="button" class="nearby-button" data-show-nearby><span>附近站点、线路</span><small>当前 ${formatRadiusKm(state.nearbyRadiusKm)} 公里，可调整</small></button></div>
    <div class="route-chip-list">${entries.length ? entries.map((entry, index) => `<button class="route-chip stop-route-chip" data-stop-route="${index}" ${entry.interval ? '' : 'disabled'}>
      <span>${escapeHtml(entry.route.source_line_name)} · ${escapeHtml(entry.route.direction)}</span>
      ${stop.isPhysicalGroup ? `<small>原始站名：${escapeHtml(entry.routeStop.name)}${entry.interval ? '' : ' · 本站无已标注1元区间'}</small>` : ''}
    </button>`).join('') : '<p class="no-route-note">从本站出发没有已标注的1元可达区间。</p>'}</div>`;
  restorePanelScroll(options.scrollTop);
  bindExitButton(backContext ? () => returnToNearby(backContext) : () => showAll(returnView));
  document.querySelector('[data-show-nearby]').onclick = () => {
    map.stop();
    selectNearbyStops(stop, { stationView:captureMapView(), returnView });
  };
  document.querySelectorAll('[data-stop-route]').forEach(btn => btn.onclick = () => {
    map.stop();
    const entry = entries[Number(btn.dataset.stopRoute)];
    if (!entry?.interval) return;
    selectRoute(entry.route, entry.routeStop,
      { returnStop:stop, stationView:captureMapView(), stationScrollTop:document.getElementById('detail-panel').scrollTop, returnView, backContext });
  });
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
  return String(value ?? '').replace(/[&<>"]/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[char]));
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

document.querySelectorAll('.mode-tab').forEach(tab => tab.onclick = () => {
  state.mode = tab.dataset.mode;
  document.querySelectorAll('.mode-tab').forEach(t => { t.classList.toggle('active', t === tab); t.setAttribute('aria-selected', t === tab); });
  const input = document.getElementById('search-input');
  input.placeholder = state.mode === 'line' ? '输入线路名称，如 1845路' : '输入站点名称';
  input.setAttribute('aria-label', state.mode === 'line' ? '搜索线路' : '搜索站点');
  search(input.value);
});
document.getElementById('search-input').addEventListener('input', e => search(e.target.value));
document.getElementById('search-input').addEventListener('keydown', e => { if (e.key === 'Escape') { e.target.value=''; search(''); } });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && state.selected && e.target.id !== 'search-input') {
    const originStop = state.selected.type === 'route' ? state.selected.originStop : null;
    if (originStop) {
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

const dataVersion = new URLSearchParams(window.location.search).get('data') || Date.now().toString();
Promise.all([
  fetch(`./data/eligible_routes.json?v=${encodeURIComponent(dataVersion)}`, { cache: 'no-store' })
    .then(response => { if (!response.ok) throw new Error(`线路数据 HTTP ${response.status}`); return response.json(); }),
  fetch(`./data/fare_intervals.json?v=${encodeURIComponent(dataVersion)}`, { cache: 'no-store' })
    .then(response => { if (!response.ok) throw new Error(`区间数据 HTTP ${response.status}`); return response.json(); })
])
  .then(([routes, intervalPayload]) => {
    (intervalPayload.directions || []).forEach(entry => {
      entry.visibleStopSet = new Set(entry.visible_stop_sequences || []);
      state.fareIntervals.set(entry.route_key, entry);
    });
    indexData(routes); drawNetwork();
    document.getElementById('route-count').textContent = routes.length.toLocaleString('zh-CN');
    document.getElementById('line-count').textContent = state.lines.size.toLocaleString('zh-CN');
    document.getElementById('stop-count').textContent = state.physicalStops.length.toLocaleString('zh-CN');
    document.getElementById('loading').classList.add('hidden');
    showAll();
    registerWebMcpTools();
  })
  .catch(error => {
    document.getElementById('loading').innerHTML = `<div><strong>数据载入失败</strong><small>${escapeHtml(error.message)}</small></div>`;
  });
