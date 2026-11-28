import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const READ = file => readFileSync(path.join(ROOT, ...file.split('/')), 'utf8');
const script = READ('bus_visualization/dist/map-plus.js');

test('站点在所有缩放级别都直接画黄点，不再聚合气泡', () => {
  assert.doesNotMatch(script, /drawClusterBubbles/, '气泡绘制函数应已移除');
  assert.doesNotMatch(script, /L\.divIcon\(\{[\s\S]*?mp-cluster/, '不应再创建聚合气泡图标');
  assert.doesNotMatch(script, /MAX_SINGLE_MARKERS/, '不应再按距离截断散点');
  assert.match(script, /drawSingleStops\(stops\);/, '应始终调用散点绘制');
  assert.match(script, /stops\.forEach\(stop => \{/, '应画全部站点');
});

test('高亮入口对合并大站按线路收集所有成员站，0 元方向取最靠前站序', () => {
  assert.match(script, /memberRouteStops/, '应按线路收集大站的所有成员站');
  assert.match(script, /intervals\.sort\(\(left, right\) => left\.originIndex - right\.originIndex\)/,
    '固定票价方向应取最靠前的成员站序');
  assert.match(script, /fixedFare \? null : interval\.farthestIndex/,
    '0 元/1 元方向应设为全程可达');
});
