/* 公交检索内核：拼音首字母、模糊匹配、大站归并、线路+站点混合查询。
 *
 * 纯函数，不依赖 DOM / Leaflet，浏览器与 Node 共用（Node 中用于单元测试）。
 * 输入由页面侧整理（线路清单 + 已按地理大站归并过的站点），输出是分组、
 * 带类型与命中原因的结果，供界面分「线路」「站点」两段渲染。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TransitSearch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_MERGE_METERS = 300;
  const DEFAULT_LINE_LIMIT = 20;
  const DEFAULT_STOP_LIMIT = 30;
  const EARTH_RADIUS_METERS = 6371000;
  const TOKEN_SEPARATOR = /[\s·・＋+，,、；;／/|]+/;

  function normalize(value) {
    let text = value == null ? '' : String(value);
    if (typeof text.normalize === 'function') text = text.normalize('NFKC');
    return text
      .toLowerCase()
      .replace(/[（]/g, '(')
      .replace(/[）]/g, ')')
      .replace(/[\s\u3000]+/g, '')
      .replace(/[·・．.、]/g, '')
      .trim();
  }

  /** 名称 → 拼音首字母串；汉字查表，数字与拉丁字母原样保留。 */
  function initialsOf(value, table) {
    const chars = table || {};
    let result = '';
    for (const char of normalize(value)) {
      if (char === '(' || char === ')') continue;
      const mapped = chars[char];
      if (mapped) result += mapped;
      else if (/[a-z0-9]/.test(char)) result += char;
    }
    return result;
  }

  function isSubsequence(target, query) {
    if (!query) return false;
    let cursor = 0;
    for (let index = 0; index < target.length && cursor < query.length; index += 1) {
      if (target[index] === query[cursor]) cursor += 1;
    }
    return cursor === query.length;
  }

  function levenshtein(left, right) {
    if (left === right) return 0;
    if (!left.length || !right.length) return Math.max(left.length, right.length);
    let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
    for (let row = 1; row <= left.length; row += 1) {
      const current = [row];
      for (let column = 1; column <= right.length; column += 1) {
        const cost = left[row - 1] === right[column - 1] ? 0 : 1;
        current[column] = Math.min(
          previous[column] + 1,
          current[column - 1] + 1,
          previous[column - 1] + cost
        );
      }
      previous = current;
    }
    return previous[right.length];
  }

  function metersBetween(first, second) {    const radians = Math.PI / 180;
    const deltaLatitude = (second[0] - first[0]) * radians;
    const deltaLongitude = (second[1] - first[1]) * radians;
    const value = Math.sin(deltaLatitude / 2) ** 2 +
      Math.cos(first[0] * radians) * Math.cos(second[0] * radians) * Math.sin(deltaLongitude / 2) ** 2;
    return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(value)));
  }

  function digitsOf(value) {
    const matches = String(value || '').match(/\d+/g);
    return matches ? matches.join('') : '';
  }

  /**
   * 单个名称的匹配评分。返回 null 表示不匹配，否则给出分数与命中方式，
   * 分数区间刻意拉开（1000 / 880 / 760 / 700 …），便于叠加热度加分后仍然稳定。
   */
  function scoreName(target, query) {
    const norm = target.norm != null ? target.norm : normalize(target.name);
    const initials = target.initials != null ? target.initials : '';
    const lengthGap = Math.max(0, norm.length - query.length);

    if (!query) return null;
    if (norm === query) return { score: 1000, reason: 'exact' };
    if (norm.startsWith(query)) {
      return { score: 880 - Math.min(160, lengthGap * 3), reason: 'prefix' };
    }
    const position = norm.indexOf(query);
    if (position > 0) {
      return { score: 760 - Math.min(160, position * 4) - Math.min(80, lengthGap), reason: 'contains' };
    }
    if (initials && initials === query) return { score: 700, reason: 'initials' };
    if (initials && initials.startsWith(query)) {
      return { score: 640 - Math.min(80, (initials.length - query.length) * 2), reason: 'initials-prefix' };
    }
    if (query.length >= 2 && initials && initials.indexOf(query) > 0) {
      return { score: 560 - Math.min(60, initials.indexOf(query) * 3), reason: 'initials-contains' };
    }
    if (query.length >= 2 && isSubsequence(norm, query)) {
      return { score: 430 - Math.min(90, lengthGap * 3), reason: 'fuzzy' };
    }
    if (query.length >= 2 && initials && isSubsequence(initials, query)) {
      return { score: 380 - Math.min(60, (initials.length - query.length) * 2), reason: 'fuzzy-initials' };
    }
    // 错别字容忍只用于中文名称，且要求数字部分完全一致：
    // 1001路 / 1002路 是完全不同的线路，不能按“错一个字”处理。
    if (query.length >= 3 && /[\u4e00-\u9fff]/.test(query) &&
      digitsOf(norm) === digitsOf(query) &&
      Math.abs(norm.length - query.length) <= 2 && levenshtein(norm, query) <= 1) {
      return { score: 300, reason: 'typo' };
    }
    return null;
  }

  function popularity(routeCount) {
    return Math.min(70, Math.log2(1 + Math.max(0, routeCount || 0)) * 12);
  }

  function compareHits(left, right) {
    if (right.score !== left.score) return right.score - left.score;
    if ((right.routeCount || 0) !== (left.routeCount || 0)) return (right.routeCount || 0) - (left.routeCount || 0);
    return String(left.name).localeCompare(String(right.name), 'zh-CN');
  }

  /**
   * 把地理大站归并成检索用大站：同名且相距不超过 mergeMeters 的站点合成一条，
   * 避免同一个站名在结果里重复出现；相距很远的重名站（如“临时站”）保持独立。
   */
  function buildStations(groups, options) {
    const config = options || {};
    const mergeMeters = Number(config.mergeMeters) > 0 ? Number(config.mergeMeters) : DEFAULT_MERGE_METERS;
    const byName = new Map();

    (groups || []).forEach((group, index) => {
      if (!group) return;
      const name = String(group.name || '').trim();
      if (!name) return;
      if (!Number.isFinite(group.latitude) || !Number.isFinite(group.longitude)) return;
      const key = String(group.key || group.groupId || `station-${index}`);
      const norm = normalize(name);
      if (!byName.has(norm)) byName.set(norm, []);
      byName.get(norm).push({
        key,
        name,
        aliases: Array.isArray(group.aliases) ? group.aliases.slice() : [name],
        latitude: group.latitude,
        longitude: group.longitude,
        lineNames: Array.isArray(group.lineNames) ? group.lineNames.slice() : [],
        routeCount: Number(group.routeCount) || 0
      });
    });

    const stations = [];
    byName.forEach(list => {
      // 贪心聚簇：线路多的站点先落位，后续同名且近邻的站点并入同一大站。
      const sorted = list.slice().sort((left, right) =>
        right.routeCount - left.routeCount || left.name.localeCompare(right.name, 'zh-CN'));
      const clusters = [];
      sorted.forEach(item => {
        const center = [item.latitude, item.longitude];
        const cluster = clusters.find(candidate =>
          metersBetween(candidate.center, center) <= mergeMeters);
        if (cluster) {
          cluster.members.push(item);
          cluster.center = weightedCenter(cluster.members);
        } else {
          clusters.push({ center, members: [item] });
        }
      });
      clusters.forEach(cluster => stations.push(mergeCluster(cluster)));
    });
    return stations;
  }

  function weightedCenter(members) {
    let latitude = 0;
    let longitude = 0;
    let weight = 0;
    members.forEach(member => {
      const memberWeight = Math.max(1, member.routeCount || 1);
      latitude += member.latitude * memberWeight;
      longitude += member.longitude * memberWeight;
      weight += memberWeight;
    });
    return weight ? [latitude / weight, longitude / weight] : [members[0].latitude, members[0].longitude];
  }

  function mergeCluster(cluster) {
    const members = cluster.members;
    const primary = members[0];
    const aliases = [];
    const lineNames = [];
    const keys = [];
    let routeCount = 0;
    members.forEach(member => {
      member.aliases.forEach(alias => {
        const name = String(alias || '').trim();
        if (name && !aliases.includes(name)) aliases.push(name);
      });
      member.lineNames.forEach(lineName => {
        if (!lineNames.includes(lineName)) lineNames.push(lineName);
      });
      keys.push(member.key);
      routeCount += member.routeCount;
    });
    const [latitude, longitude] = weightedCenter(members);
    return {
      name: primary.name,
      aliases: aliases.length ? aliases : [primary.name],
      positions: members.length,
      keys,
      latitude,
      longitude,
      lineNames,
      routeCount
    };
  }

  function buildIndex(input) {
    const payload = input || {};
    const lines = (payload.lines || []).map(line => {
      const name = String(line.name || '').trim();
      return {
        name,
        norm: normalize(name),
        initials: initialsOf(name, payload.charInitials),
        directions: Number(line.directions) || 1
      };
    }).filter(line => line.name);

    const stations = (payload.stations || []).map(station => {
      const name = String(station.name || '').trim();
      const aliases = Array.isArray(station.aliases) && station.aliases.length
        ? station.aliases.map(alias => String(alias || '').trim()).filter(Boolean)
        : [name];
      return {
        name,
        norm: normalize(name),
        initials: initialsOf(name, payload.charInitials),
        aliasEntries: aliases.map(alias => ({
          name: alias,
          norm: normalize(alias),
          initials: initialsOf(alias, payload.charInitials)
        })),
        lineNames: Array.isArray(station.lineNames) ? station.lineNames : [],
        positions: Number(station.positions) || 1,
        keys: Array.isArray(station.keys) ? station.keys : [],
        routeCount: Number(station.routeCount) || 0,
        latitude: Number(station.latitude),
        longitude: Number(station.longitude)
      };
    }).filter(station => station.name && Number.isFinite(station.latitude) && Number.isFinite(station.longitude));

    const lineByName = new Map();
    lines.forEach(line => {
      if (!lineByName.has(line.norm)) lineByName.set(line.norm, []);
      lineByName.get(line.norm).push(line);
    });

    return {
      lines,
      stations,
      lineByName,
      charInitials: payload.charInitials || {}
    };
  }

  function normalizeForTokens(value) {
    let text = value == null ? '' : String(value);
    if (typeof text.normalize === 'function') text = text.normalize('NFKC');
    return text.toLowerCase().replace(/[（]/g, '(').replace(/[）]/g, ')');
  }

  function tokenize(query) {
    // 先按分隔符切分，再逐段 normalize：normalize 会去掉空格，不能提前调用。
    return normalizeForTokens(query)
      .split(TOKEN_SEPARATOR)
      .map(token => normalize(token))
      .filter(Boolean);
  }

  function lineMatches(index, query) {
    const hits = [];
    index.lines.forEach(line => {
      const match = scoreName(line, query);
      if (!match) return;
      hits.push({
        name: line.name,
        directions: line.directions,
        routeCount: line.directions,
        score: match.score + Math.min(40, line.directions * 8),
        reason: match.reason
      });
    });
    return hits;
  }

  function stationMatches(index, query) {
    const hits = [];
    index.stations.forEach(station => {
      let best = scoreName(station, query);
      let matchedAlias = null;
      // 大站可能有多个原始站名（上/下行不同叫法），逐个比对取最高分。
      station.aliasEntries.forEach(aliasEntry => {
        if (aliasEntry.norm === station.norm) return;
        const match = scoreName(aliasEntry, query);
        if (!match) return;
        const penalized = match.score - 20;
        if (!best || penalized > best.score) {
          best = { score: penalized, reason: match.reason };
          matchedAlias = aliasEntry.name;
        }
      });
      if (!best) return;
      hits.push({
        name: station.name,
        aliases: station.aliasEntries.map(alias => alias.name),
        matchedAlias,
        lineNames: station.lineNames,
        positions: station.positions,
        keys: station.keys,
        routeCount: station.routeCount,
        latitude: station.latitude,
        longitude: station.longitude,
        score: best.score + popularity(station.routeCount),
        reason: best.reason
      });
    });
    return hits;
  }

  function isLineToken(token, index) {
    if (!token) return false;
    if (index.lineByName.has(token)) return true;
    if (/^\d{1,4}(路|线)?$/.test(token)) return true;
    if (/^\d{1,4}(路|线)/.test(token)) return true;
    // 纯文字线路名（如“上嘉线”“隧道六线”）只有在能确定是线路前缀时才按线路处理，
    // 否则“人民路”这类站名会被误判。
    for (const norm of index.lineByName.keys()) {
      if (norm.startsWith(token) && token.length >= 2 && /[路线]$/.test(norm)) return true;
    }
    return false;
  }

  /** 没有空格时，尝试在开头切出线路名：「71路静安寺」→「71路」+「静安寺」。 */
  function splitWithoutSeparator(query, index) {
    // 从最长前缀开始试，优先切出完整线路名，避免把「71路」切成「7」+「1路…」。
    const maxLength = Math.min(10, query.length - 2);
    for (let length = maxLength; length >= 2; length -= 1) {
      const head = query.slice(0, length);
      const tail = query.slice(length);
      if (!tail || /^[路线]$/.test(tail)) continue;
      const isExactLine = index.lineByName.has(head);
      const extendsToLine = !/^[0-9]/.test(tail) && [...index.lineByName.keys()]
        .some(norm => norm.length > head.length && norm.startsWith(head));
      const looksLikeLine = isExactLine ||
        (extendsToLine && (/^\d{1,4}(路|线)?$/.test(head) || /[路线]$/.test(head)));
      if (!looksLikeLine || !isLineToken(head, index)) continue;
      return [head, tail];
    }
    return null;
  }

  function servedByLines(station, lineHits) {
    if (!lineHits.length) return [];
    return lineHits
      .filter(hit => station.lineNames.includes(hit.name))
      .map(hit => hit.name);
  }

  function limitHits(hits, limit) {
    const sorted = hits.slice().sort(compareHits);
    return { items: sorted.slice(0, limit), truncated: sorted.length > limit, total: sorted.length };
  }

  /**
   * 主检索入口。
   * 返回 { intent, tokens, lineHits, stopHits, totals }：
   *   intent = 'empty' | 'line' | 'stop' | 'both'（单关键词同时命中）| 'mixed'（线路+站点）
   */
  function search(index, rawQuery, options) {
    const config = options || {};
    const lineLimit = Number(config.lineLimit) > 0 ? Number(config.lineLimit) : DEFAULT_LINE_LIMIT;
    const stopLimit = Number(config.stopLimit) > 0 ? Number(config.stopLimit) : DEFAULT_STOP_LIMIT;
    const query = normalize(rawQuery);
    const empty = { query: String(rawQuery || ''), tokens: [], intent: 'empty', lineHits: [], stopHits: [], totals: { lines: 0, stops: 0 } };
    if (!index || !query) return empty;

    let tokens = tokenize(rawQuery);
    if (tokens.length === 1) {
      const split = splitWithoutSeparator(tokens[0], index);
      if (split) tokens = split;
    }

    let lineHits = [];
    let stopHits = [];

    if (tokens.length >= 2) {
      const lineTokens = tokens.filter(token => isLineToken(token, index));
      const stopTokens = tokens.filter(token => !lineTokens.includes(token));

      lineTokens.forEach(token => {
        lineMatches(index, token).forEach(hit => lineHits.push(hit));
      });
      // 同一线路被多个关键词命中时保留最高分。
      const lineMap = new Map();
      lineHits.forEach(hit => {
        const existing = lineMap.get(hit.name);
        if (!existing || hit.score > existing.score) lineMap.set(hit.name, hit);
      });
      lineHits = [...lineMap.values()];

      stopTokens.forEach(token => {
        stationMatches(index, token).forEach(hit => stopHits.push(hit));
      });
      const stopMap = new Map();
      stopHits.forEach(hit => {
        const existing = stopMap.get(hit.name);
        if (!existing || hit.score > existing.score) stopMap.set(hit.name, hit);
      });
      stopHits = [...stopMap.values()];

      if (lineHits.length) {
        // 线路结果补上「这些站名的匹配站」，站点结果标出「经过的线路」，双向对齐。
        lineHits.forEach(hit => {
          hit.matchedStops = stopHits
            .filter(station => station.lineNames.includes(hit.name))
            .map(station => station.name)
            .slice(0, 6);
          if (hit.matchedStops.length) hit.score += 80;
        });
        stopHits.forEach(station => {
          const served = servedByLines(station, lineHits);
          if (served.length) {
            station.servedBy = served.slice(0, 6);
            station.score += 120;
          }
        });
      }
    } else if (tokens.length === 1) {
      lineHits = lineMatches(index, tokens[0]);
      stopHits = stationMatches(index, tokens[0]);
    }

    const limitedLines = limitHits(lineHits, lineLimit);
    const limitedStops = limitHits(stopHits, stopLimit);
    let intent = 'empty';
    if (limitedLines.total && limitedStops.total) intent = tokens.length >= 2 ? 'mixed' : 'both';
    else if (limitedLines.total) intent = 'line';
    else if (limitedStops.total) intent = 'stop';
    return {
      query: String(rawQuery || ''),
      tokens,
      intent,
      lineHits: limitedLines.items,
      stopHits: limitedStops.items,
      totals: { lines: limitedLines.total, stops: limitedStops.total }
    };
  }

  return {
    buildIndex,
    buildStations,
    search,
    normalize,
    initialsOf,
    scoreName,
    tokenize,
    isSubsequence,
    levenshtein,
    metersBetween,
    DEFAULT_MERGE_METERS
  };
});
