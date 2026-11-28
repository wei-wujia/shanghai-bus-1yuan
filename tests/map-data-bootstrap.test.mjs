import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.join(ROOT, 'bus_visualization/dist/map-data-bootstrap.js');
const CANCELLED = '嘉定区江桥医院免费健康直通车';
const script = readFileSync(SOURCE, 'utf8');

const route = name => ({ source_line_name: name, stops: [] });

function loadBootstrap({ indexPayload = {}, indexOk = true, fullRoutes = [] } = {}) {
  const urls = [];
  const responseOf = payload => ({
    ok: true,
    status: 200,
    headers: { get: () => '0' },
    json: async () => payload
  });
  const context = {
    URL,
    console,
    document: { getElementById: id => (id === 'map' ? {} : null) },
    performance: { now: () => 0 }
  };
  context.window = {
    addEventListener() {},
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      urls.push(url);
      if (url.includes('index.json')) {
        return indexOk ? responseOf(indexPayload)
          : { ok: false, status: 404, headers: { get: () => '0' }, json: async () => ({}) };
      }
      return responseOf(fullRoutes);
    },
    MapDataCodec: {
      decodeIndex: payload => ({
        routes: payload.routes || [],
        bounds: payload.bounds || [],
        initials: payload.initials || {}
      })
    }
  };
  vm.createContext(context);
  vm.runInContext(script, context);
  return { fetch: context.window.fetch, meta: context.window.MapPlusData, urls };
}

test('索引路径：撤销线路不会进入地图', async () => {
  const { fetch } = loadBootstrap({
    indexPayload: { source: {}, routes: [route(CANCELLED), route('1001路')] }
  });
  const response = await fetch('./data/eligible_routes.json?v=1');
  const names = (await response.json()).map(item => item.source_line_name);
  assert.deepEqual(names, ['1001路']);
});

test('回退路径：完整 JSON 里的撤销线路也会被剔除', async () => {
  const { fetch, meta } = loadBootstrap({
    indexOk: false,
    fullRoutes: [route(CANCELLED), route('1001路')]
  });
  const response = await fetch('./data/eligible_routes.json?v=1');
  const names = (await response.json()).map(item => item.source_line_name);
  assert.deepEqual(names, ['1001路']);
  assert.equal(meta.source, 'fallback');
});
