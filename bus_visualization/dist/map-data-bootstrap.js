/* 首屏数据接入层：把 9.2MB 的整份线路 JSON 换成 1.1MB 的紧凑索引。
 *
 * 为什么要拦截 fetch：原地图页固定请求 `data/eligible_routes.json`（约 9.2MB，
 * 其中 5MB 是线路逐点走向）。为了在不改动原有代码的前提下换成轻量数据源，这里在
 * app.js 之前安装一个 fetch 垫片：命中线路数据请求时，改为读取 map/index.json
 * 并交给 map-data-codec.js 还原成原来的字段结构，调用方完全无感知。
 *
 * 索引读取失败（例如本地还没生成 map/index.json）时自动退回原始请求，
 * 页面行为与优化前一致。
 *
 * 已撤销线路在地图层最后兜底过滤：即使 map/index.json 尚未重建，或退回的完整 JSON
 * 仍含旧线路，也不会出现在地图上。原始数据文件本身不删除。
 * 清单须与 tools/build_map_index.py 的 EXCLUDED_LINES 保持一致（有单测校验）。
 */
(function () {
  'use strict';
  const codec = window.MapDataCodec;
  if (!codec || !window.fetch) return;
  // 只有地图页需要这份数据；录入页（fare-editor）仍按原方式加载完整数据。
  if (!document.getElementById('map')) return;

  const nativeFetch = window.fetch.bind(window);
  const ROUTE_DATA_PATTERN = /(^|\/)data\/eligible_routes\.json(\?|$)/;
  const EXCLUDED_LINES = new Set(['嘉定区江桥医院免费健康直通车']);
  const started = (window.performance && performance.now()) || Date.now();
  const data = window.MapPlusData = {
    source: 'pending',
    mode: 'index',
    error: null,
    indexBytes: 0,
    elapsedMs: 0,
    counts: null,
    bounds: null,
    initials: null
  };

  let pending = null;

  function indexUrl(requestUrl) {
    let version = '';
    try {
      version = new URL(requestUrl, location.href).searchParams.get('v') || '';
    } catch (error) {
      version = '';
    }
    // 版本参数为空时不拼查询串：让 index.json 走 no-cache 协商缓存，
    // 数据未变时 304 复用本地副本，不再每次访问都强制重下。
    return version ? `./data/map/index.json?v=${encodeURIComponent(version)}` : './data/map/index.json';
  }

  function filterExcluded(routes) {
    if (!Array.isArray(routes)) return routes;
    return routes.filter(route => !EXCLUDED_LINES.has(route && route.source_line_name));
  }

  function syntheticResponse(routes) {
    // 只需要满足 app.js 用到的 ok / status / json 三个成员，避免再序列化一次。
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      url: './data/map/index.json',
      async json() { return routes; },
      async text() { return JSON.stringify(routes); }
    };
  }

  function loadIndex(requestUrl) {
    if (!pending) {
      pending = nativeFetch(indexUrl(requestUrl), { cache: 'no-cache' })
        .then(response => {
          if (!response.ok) throw new Error(`索引 HTTP ${response.status}`);
          data.indexBytes = Number(response.headers && response.headers.get('content-length')) || 0;
          return response.json();
        })
        .then(payload => {
          const decoded = codec.decodeIndex(payload);
          data.source = 'index';
          data.mode = 'index';
          data.counts = payload.source || null;
          data.bounds = decoded.bounds;
          data.initials = decoded.initials;
          data.elapsedMs = Math.round(((window.performance && performance.now()) || Date.now()) - started);
          window.__mapIndexMeta = {
            bounds: decoded.bounds,
            initials: decoded.initials,
            counts: payload.source || null,
            generatedAt: decoded.generatedAt
          };
          return filterExcluded(decoded.routes);
        })
        .catch(error => {
          data.error = String((error && error.message) || error);
          pending = null;
          return null;
        });
    }
    return pending;
  }

  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (!ROUTE_DATA_PATTERN.test(url)) return nativeFetch(input, init);
    return loadIndex(url).then(routes => {
      if (routes) return syntheticResponse(routes);
      // 索引不可用：退回原始 9.2MB 请求，保证页面仍能打开（同样过滤撤销线路）。
      data.source = 'fallback';
      data.mode = 'fallback';
      return nativeFetch(input, init).then(response => {
        if (!response.ok) return response;
        return response.json().then(routes => syntheticResponse(filterExcluded(routes)));
      });
    });
  };

  window.addEventListener('error', event => {
    if (!data.error && event && event.message) data.error = String(event.message);
  });
})();
