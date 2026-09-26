import argparse
import json
import random
import subprocess
import time
from collections import Counter, defaultdict
from pathlib import Path

import requests
from config import AMAP_KEY
from utils.amap_api import (atomic_write_json, choose_candidates, is_eligible_price,
                            line_key, price_category, safe_line_filename,
                            fare_type, response_route_label, serialize_route, validate_route)

CITY = "上海"
LINE_LIST_FILE = Path("data/line_names_8684.txt")
RAW_DIR = Path("data/raw")
CACHE_FILE = Path("data/fetch_detail_cache.json")
OUTPUT_DIR = Path("data/processed")
REQUEST_DELAY = 0.7
RANDOM_DELAY_RANGE = 0.1
MAX_RETRY = 3
RETRY_WAIT_BASE = 5

SEARCH_ALIASES = {
    # 乐朱线的高德检索索引仍使用旧名“朱泾5路”。
    "乐朱线": "朱泾5路",
    "松江2路内环": "松江2路", "松江2路外环": "松江2路",
    "松江3路内圈(谷阳路方向)": "松江3路", "松江3路外圈(大学城方向)": "松江3路",
    "松江24路(广富林路方向)": "松江24路", "松江24路(谷阳北路方向)": "松江24路",
    "松江42路内圈(沪松公路方向)": "松江42路", "松江42路外圈(涞寅路方向)": "松江42路",
    "松江66路内圈(茸北方向)": "松江66路",
    "松江DZ13路": "松江DZ13路", "松江DZ14路": "松江DZ14路",
    "自贸区公交2号线": "保税区公交2号线",
    "保税区4号线/自贸区4号线": "保税区公交4号线",
    "洋泾便民巴士": "洋泾巴士",
    "医疗服务专线": "医疗专线",
    # 2025-12-28 起“江五线”更名为“江奉线”；高德检索索引仍需旧名。
    "江奉线": "江五线",
    # 高德完整关键词无结果，去掉末尾“线”后可返回并严格匹配。
    "青浦DZ9线": "青浦DZ9",
}

# 名称检索没有索引，但可由高德站点查询确认的线路方向 ID。
LINE_ID_OVERRIDES = {
    "嘉定区江桥医院免费健康直通车": ("900000230869", "900000230868"),
    "航头鹤沙社区卫生服务中心单环线班车": ("900000146911",),
    "高东免费班车": ("900000174121", "900000174122"),
    "红阳定班车": ("900000131567", "900000131566"),
}

# 已人工判定无需继续处理的复核项。保留原始数据和汇总统计，仅不再写入复核清单。
REVIEW_EXCLUSIONS = frozenset({
    "1688路", "三港线", "华新5路", "南陆线", "周南线", "周南线(大站车)",
    "奉南专线", "崇明乡村3路", "崇明乡村6路", "廊下1路", "松练专线",
    "松莘线区间", "莘南专线", "陆家嘴观光线",
})


def load_json(path, default):
    try:
        with path.open("r", encoding="utf-8") as stream:
            return json.load(stream)
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return default


def load_line_names():
    with LINE_LIST_FILE.open("r", encoding="utf-8") as stream:
        return list(dict.fromkeys(line.strip() for line in stream if line.strip()))


def existing_raw_index(line_names):
    """索引 raw 内所有线路候选；一个响应可覆盖多个清单线路。"""
    wanted = defaultdict(list)
    for name in line_names:
        wanted[line_key(name)].append(name)
    result = {}
    safe_names = {safe_line_filename(name): name for name in line_names}
    for path in RAW_DIR.rglob("*.json"):
        relative_stem = path.relative_to(RAW_DIR).with_suffix("").as_posix()
        direct_target = safe_names.get(path.stem)
        targets = [direct_target] if direct_target else wanted.get(line_key(relative_stem), [])
        if len(targets) == 1:
            target = targets[0]
            # 同时存在旧别名和当前名称时，优先使用与当前清单完全同名的文件。
            if target not in result or path.stem == safe_line_filename(target):
                result[target] = path
        payload = load_json(path, [])
        if isinstance(payload, list):
            for candidate in payload:
                if not isinstance(candidate, dict):
                    continue
                candidate_targets = wanted.get(line_key(response_route_label(candidate)), [])
                if len(candidate_targets) == 1 and candidate_targets[0] not in result:
                    result[candidate_targets[0]] = path
    return result


def interpret_amap_response(data):
    if data.get("status") == "1":
        return "ok", data.get("buslines", []), ""
    info = data.get("info", "未知错误")
    if info in {"USER_DAILY_QUERY_OVER_LIMIT", "DAILY_QUERY_OVER_LIMIT"}:
        return "quota_exceeded", [], info
    if any(word in info.upper() for word in ("CUQPS", "QPS", "LIMIT")):
        return "rate_limited", [], info
    return "failed", [], info


def get_bus_line_detail_with_curl(params, endpoint="linename"):
    """Windows TLS 异常时使用系统 curl 作为备用请求通道。"""
    command = ["curl.exe", "--ssl-no-revoke", "-sS", "--get",
               f"https://restapi.amap.com/v3/bus/{endpoint}"]
    for key, value in params.items():
        command.extend(["--data-urlencode", f"{key}={value}"])
    try:
        completed = subprocess.run(command, check=True, capture_output=True, timeout=30)
        return interpret_amap_response(json.loads(completed.stdout.decode("utf-8")))
    except (subprocess.SubprocessError, ValueError, OSError) as exc:
        return "retry", [], f"备用请求失败: {exc}"


def get_bus_line_detail_by_ids(line_ids):
    """按人工核实的高德线路 ID 获取完整方向详情。"""
    candidates = []
    for position, line_id in enumerate(line_ids):
        params = {"key": AMAP_KEY, "id": line_id, "extensions": "all"}
        for retry in range(MAX_RETRY):
            try:
                response = requests.get("https://restapi.amap.com/v3/bus/lineid", params=params, timeout=15)
                result = interpret_amap_response(response.json())
            except requests.ConnectionError:
                result = get_bus_line_detail_with_curl(params, "lineid")
            except (requests.RequestException, ValueError) as exc:
                result = ("retry", [], str(exc))
            if result[0] == "rate_limited" and retry + 1 < MAX_RETRY:
                time.sleep(RETRY_WAIT_BASE * (retry + 1))
                continue
            break
        if result[0] != "ok":
            return result
        candidates.extend(result[1])
        if position + 1 < len(line_ids):
            time.sleep(max(0.6, REQUEST_DELAY))
    return "ok", candidates, ""


def get_bus_line_detail(line_name):
    if line_name in LINE_ID_OVERRIDES:
        return get_bus_line_detail_by_ids(LINE_ID_OVERRIDES[line_name])
    params = {"key": AMAP_KEY, "city": CITY, "keywords": SEARCH_ALIASES.get(line_name, line_name),
              "extensions": "all", "offset": 20, "page": 1}
    for retry in range(MAX_RETRY):
        try:
            response = requests.get("https://restapi.amap.com/v3/bus/linename", params=params, timeout=15)
            result = interpret_amap_response(response.json())
            if result[0] == "rate_limited":
                time.sleep(RETRY_WAIT_BASE * (retry + 1))
                continue
            return result
        except requests.ConnectionError:
            # 部分 Windows 环境会在证书吊销检查不可用时重置连接。
            return get_bus_line_detail_with_curl(params)
        except (requests.RequestException, ValueError) as exc:
            if retry + 1 == MAX_RETRY:
                return "retry", [], str(exc)
            time.sleep(2 + retry)
    return "retry", [], "超过最大重试次数"


def build_outputs(line_names, raw_index, state):
    eligible, one_yuan, reviews, line_summaries = [], [], [], []
    accepted_fare_types = Counter()
    line_status_counts, direction_price_counts = Counter(), Counter()
    for query in line_names:
        path = raw_index.get(query)
        if path is None:
            detail = state.get("lines", {}).get(query, {})
            status = detail.get("status", "pending")
            line_status_counts[status] += 1
            if status != "pending":
                if query not in REVIEW_EXCLUSIONS:
                    reviews.append({"line_name": query, **detail})
            continue
        candidates = load_json(path, [])
        match_status, matched, reason = choose_candidates(query, candidates)
        if match_status != "matched":
            line_status_counts[match_status] += 1
            if query not in REVIEW_EXCLUSIONS:
                reviews.append({"line_name": query, "status": match_status, "reason": reason,
                                "source": str(path), "candidate_names": [x.get("name", "") for x in candidates]})
            continue
        categories, validation_errors = Counter(), []
        line_status_counts["matched"] += 1
        for route in matched:
            category = price_category(route)
            categories[category] += 1
            errors = validate_route(route)
            if errors:
                validation_errors.append({"amap_line_id": route.get("id", ""), "errors": errors})
            if is_eligible_price(route, query) and not errors:
                serialized = serialize_route(query, route, str(path))
                eligible.append(serialized)
                accepted_fare_types[serialized["fare_type"]] += 1
                if serialized["fare_type"] == "fixed_one":
                    one_yuan.append(serialized)
            elif not errors and query not in REVIEW_EXCLUSIONS:
                reviews.append({"line_name": query, "status": category, "source": str(path),
                                "amap_line_id": route.get("id", ""),
                                "amap_line_name": route.get("name", ""),
                                "basic_price": route.get("basic_price", ""),
                                "total_price": route.get("total_price", "")})
        if validation_errors and query not in REVIEW_EXCLUSIONS:
            reviews.append({"line_name": query, "status": "invalid_data", "source": str(path),
                            "validation_errors": validation_errors})
        direction_price_counts.update(categories)
        line_summaries.append({"line_name": query, "source": str(path),
                               "matched_directions": len(matched), "price_categories": dict(categories),
                               "validation_errors": validation_errors})
    report = {"candidate_lines": len(line_names), "raw_files_used": len(raw_index),
              "accepted_directions": len(eligible),
              "accepted_one_yuan_directions": len(one_yuan),
              "accepted_zero_yuan_directions": accepted_fare_types["fixed_zero"],
              "accepted_starts_at_one_directions": accepted_fare_types["starts_at_one"],
              "line_status_counts": dict(sorted(line_status_counts.items())),
              "direction_price_counts": dict(sorted(direction_price_counts.items())),
              "lines": line_summaries}
    atomic_write_json(OUTPUT_DIR / "eligible_routes.json", eligible)
    # 保留旧输出的准确语义，便于已有下游继续只读取 1 元线路。
    atomic_write_json(OUTPUT_DIR / "one_yuan_routes.json", one_yuan)
    atomic_write_json(OUTPUT_DIR / "review_required.json", reviews)
    atomic_write_json(OUTPUT_DIR / "summary.json", report)
    return report


def main():
    parser = argparse.ArgumentParser(description="抓取并整理上海公交线路及站点坐标")
    parser.add_argument("--rebuild-only", action="store_true", help="仅使用已有原始响应重建结果")
    parser.add_argument("--limit", type=int, default=None, help="本次最多请求的线路数")
    parser.add_argument("--retry-line", action="append", default=[], help="清除指定线路旧断点后重试，可重复使用")
    args = parser.parse_args()
    if not LINE_LIST_FILE.exists():
        raise SystemExit(f"未找到线路清单: {LINE_LIST_FILE}")
    if not args.rebuild_only and not AMAP_KEY:
        raise SystemExit("未设置 AMAP_KEY 环境变量；请配置新密钥后重试")
    line_names = load_line_names()
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    state = load_json(CACHE_FILE, {"version": 2, "lines": {}})
    if not isinstance(state.get("lines"), dict):
        state = {"version": 2, "lines": {}}
    for retry_line in args.retry_line:
        state["lines"].pop(retry_line, None)
    if args.retry_line:
        atomic_write_json(CACHE_FILE, state)
    raw_index = existing_raw_index(line_names)
    # --retry-line 不仅清除断点，也强制对该线路重新请求并生成同名 raw。
    # 这能处理“其他线路的模糊响应中恰好夹带本线路”的情况。
    for retry_line in args.retry_line:
        raw_index.pop(retry_line, None)
    print(f"线路白名单 {len(line_names)} 条；已有数据跳过 {len(raw_index)} 条")
    requests_made = 0
    report = None
    try:
        if not args.rebuild_only:
            for position, line_name in enumerate(line_names, 1):
                terminal = state["lines"].get(line_name, {}).get("status") in {"failed", "not_found", "ambiguous"}
                if line_name in raw_index or terminal:
                    continue
                if args.limit is not None and requests_made >= args.limit:
                    break
                api_status, candidates, error = get_bus_line_detail(line_name)
                requests_made += 1
                if api_status == "quota_exceeded":
                    print(f"[{position}/{len(line_names)}] 当日额度已用完，停止抓取；下次仍从 {line_name} 开始")
                    break
                if api_status == "ok":
                    match_status, _, reason = choose_candidates(line_name, candidates)
                    if candidates:
                        path = RAW_DIR / f"{safe_line_filename(line_name)}.json"
                        atomic_write_json(path, candidates)
                        raw_index[line_name] = path
                    state["lines"][line_name] = {"status": match_status, "reason": reason,
                        "candidate_names": [item.get("name", "") for item in candidates]}
                else:
                    state["lines"][line_name] = {"status": api_status, "reason": error}
                atomic_write_json(CACHE_FILE, state)
                # 每条请求完成后同步汇总。无结果也会立即体现在审查与统计中。
                report = build_outputs(line_names, raw_index, state)
                print(f"[{position}/{len(line_names)}] {line_name}: {state['lines'][line_name]['status']}")
                time.sleep(max(0.6, REQUEST_DELAY + random.uniform(-RANDOM_DELAY_RANGE / 2, RANDOM_DELAY_RANGE / 2)))
    finally:
        # 正常退出、异常或 Ctrl+C 时均以当前 raw 和断点重建 processed。
        report = build_outputs(line_names, raw_index, state)
    concise = report | {"lines": f"{len(report['lines'])} 条明细，见 summary.json"}
    print(json.dumps(concise, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
