import argparse
import json
import random
import shutil
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path

from config import AMAP_KEY
from utils.amap_api import (FARE_OVERRIDES_BY_ID, atomic_write_json, choose_candidates,
                            is_eligible_price, line_key, price_category, safe_line_filename,
                            response_route_label, serialize_route, validate_route)
from utils.request_amap import AmapRequestError, QuotaExceededError, request_amap_json

ROOT = Path(__file__).resolve().parent
TOOLS_DIR = ROOT / "tools"

CITY = "上海"
LINE_LIST_FILE = Path("data/line_names_8684.txt")
RAW_DIR = Path("data/raw")
# 强制重抓时新响应先落这里，与 data/raw 比对后才决定是否合入。
REFRESH_DIR = RAW_DIR / "_next"
# 合入前的旧文件备份，出问题可从这里找回。
REFRESH_BACKUP_DIR = RAW_DIR / "_backup"
CACHE_FILE = Path("data/fetch_detail_cache.json")
OUTPUT_DIR = Path("data/processed")
REQUEST_DELAY = 0.7
RANDOM_DELAY_RANGE = 0.1
MAX_RETRY = 3
RETRY_WAIT_BASE = 5

BUS_LINEID_URL = "https://restapi.amap.com/v3/bus/lineid"
BUS_LINENAME_URL = "https://restapi.amap.com/v3/bus/linename"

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
    # 2026-11-27 新增：搜索“南航线”时高德夹带的 0 元医院班车，无独立检索索引。
    "龙华医院上南航头线": ("900000220989", "900000220979"),
    "龙华医院惠南航头线": ("900000220981", "900000220978"),
    # 关键词“松莘线区间”会误命中“松莘线B线(辰花路区间)”，用 ID 精确取。
    "松莘线区间": ("900000155491", "900000155490"),
    # 2026-11-27 新增三条 0 元接驳线：名称检索不全或无索引，用 ID 精确取。
    "欢乐谷免费接驳线": ("900000055617", "900000055616"),
    "玛雅接驳车": ("900000129287", "900000129286"),
    "佛罗伦萨小镇接驳线": ("900000193316", "900000193315"),
    # 2026-11-27 同义词检索发现的 0 元线路（其余候选已停运或不对外开放，未纳入）。
    "沪东工作日早高峰定制班车": ("900000234007",),
    "漕河泾开发区班车B线": ("900000050472",),
    "文旅接驳专线GATEM班车": ("900000259881",),
}

# 已人工判定无需继续处理的复核项。保留原始数据和汇总统计，仅不再写入复核清单。
REVIEW_EXCLUSIONS = frozenset({
    "莘南专线",  # 2026-08 改名且改为 2 元，暂留原始数据，不进地图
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
        # _next（重抓待比对）与 _backup（合入前备份）不是生效数据，跳过。
        if any(part.startswith("_") for part in path.relative_to(RAW_DIR).parts):
            continue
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
        candidates = data.get("buslines", [])
        for candidate in candidates:
            if not isinstance(candidate, dict):
                continue
            # 票价人工修正注册表在 utils.amap_api（FARE_OVERRIDES_BY_ID 层）：
            # 按 ID 从源头改写候选，修正值随 raw 落盘并被变更比对感知。
            override = FARE_OVERRIDES_BY_ID.get(str(candidate.get("id", "")))
            if override:
                candidate["basic_price"], candidate["total_price"] = override
        return "ok", candidates, ""
    info = data.get("info", "未知错误")
    if info in {"USER_DAILY_QUERY_OVER_LIMIT", "DAILY_QUERY_OVER_LIMIT"}:
        return "quota_exceeded", [], info
    if any(word in info.upper() for word in ("CUQPS", "QPS", "LIMIT")):
        return "rate_limited", [], info
    return "failed", [], info


def _request_line_detail(params, url):
    """统一经 utils.request_amap_json 请求线路详情。

    限流与网络异常按次数退避重试，连接被重置时改走系统 curl，额度用尽
    立即返回 quota_exceeded（主循环会停轮，下次仍从该线路开始）。两条
    历史路径（lineid / linename）此前各有一套重试口径，这里收敛为一套。
    """
    try:
        payload = request_amap_json(url, params, timeout=15,
                                    max_attempts=MAX_RETRY, retry_wait_base=RETRY_WAIT_BASE)
    except QuotaExceededError as exc:
        return "quota_exceeded", [], str(exc)
    except AmapRequestError as exc:
        return "retry", [], str(exc)
    return interpret_amap_response(payload)


def get_bus_line_detail_by_ids(line_ids):
    """按人工核实的高德线路 ID 获取完整方向详情。"""
    candidates = []
    for position, line_id in enumerate(line_ids):
        params = {"key": AMAP_KEY, "id": line_id, "extensions": "all"}
        result = _request_line_detail(params, BUS_LINEID_URL)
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
    return _request_line_detail(params, BUS_LINENAME_URL)


def raw_signature(payload):
    """给一份高德原始响应算指纹，用来判断“这条线路的数据有没有变”。

    只取跟本项目相关的字段：方向数、每方向的站点名序列、票价与折线。
    高德偶尔会调整无关字段，那种变化不算改线，不该触发变更清单。
    """
    if not isinstance(payload, list):
        return ("empty",)
    parts = []
    for route in sorted(payload, key=lambda item: str(item.get("id", ""))):
        stops = route.get("busstops") or []
        parts.append((
            str(route.get("id", "")),
            response_route_label(route),
            tuple(str(stop.get("name", "")) for stop in stops),
            str(route.get("basic_price", "")),
            str(route.get("total_price", "")),
            str(route.get("polylines", "")),
        ))
    return tuple(parts)


def read_lines_file(path):
    """从文本文件读取线路名清单（每行一条，空行与 # 注释忽略）。"""
    names = []
    with Path(path).open("r", encoding="utf-8-sig") as stream:
        for line in stream:
            text = line.strip()
            if not text or text.startswith("#"):
                continue
            names.append(text)
    return list(dict.fromkeys(names))


def merge_refreshed(line_names, raw_index, refreshed, state):
    """把重抓到的新响应与现有 raw 比对，决定是否覆盖。

    只有真正变了才覆盖，且覆盖前先把旧文件备份到 _backup，
    这样即使判断失误也能立刻还原。抓取失败的线路不在 refreshed 里，
    旧数据原封不动保留。
    """
    summary = {"refreshed": 0, "changed": [], "unchanged": [], "failed": []}
    for line_name in line_names:
        new_payload = refreshed.get(line_name)
        if new_payload is None:
            continue
        summary["refreshed"] += 1
        old_path = raw_index.get(line_name)
        old_payload = load_json(old_path, []) if old_path else None
        if old_path is None:
            # 原本没有数据的线路，直接写入。
            path = RAW_DIR / f"{safe_line_filename(line_name)}.json"
            atomic_write_json(path, new_payload)
            raw_index[line_name] = path
            summary["changed"].append({"line_name": line_name, "reason": "新增线路"})
            continue
        if raw_signature(old_payload) == raw_signature(new_payload):
            summary["unchanged"].append(line_name)
            continue
        # 有变化：先备份再覆盖。
        REFRESH_BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        backup = REFRESH_BACKUP_DIR / f"{safe_line_filename(line_name)}.json"
        shutil.copy2(old_path, backup)
        atomic_write_json(old_path, new_payload)
        summary["changed"].append({"line_name": line_name, "reason": "站点/走向/票价有变化",
                                    "backup": str(backup)})
    # 清理临时目录
    if REFRESH_DIR.exists():
        shutil.rmtree(REFRESH_DIR, ignore_errors=True)
    return raw_index, summary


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


def report_changes():
    """抓取完成后与基线快照对比，生成“本次变更清单”。

    基线快照由 `python tools/data_maintain.py snapshot` 生成。人工复核完受影响的
    1 元区间标注后重新生成基线，下次抓取就能自动看出改了什么——
    不用再靠人肉比对站点、走向和票价。
    """
    if str(TOOLS_DIR) not in sys.path:
        sys.path.insert(0, str(TOOLS_DIR))
    from datamaint import diffing, report as report_module, snapshot as snapshot_module
    from datamaint.common import (BASELINE_SNAPSHOT, REPORTS_DIR, load_json, write_json,
                                  write_text)

    baseline = snapshot_module.read_snapshot(BASELINE_SNAPSHOT)
    if baseline is None:
        print("! 未找到基线快照，跳过变更比对"
              "（可先运行 python tools/data_maintain.py snapshot 建立基线）")
        return
    routes = load_json(OUTPUT_DIR / "eligible_routes.json", [])
    if not routes:
        return
    current = snapshot_module.capture(routes, source="data/processed/eligible_routes.json")
    result = diffing.diff_snapshots(baseline, current)
    write_json(OUTPUT_DIR / "route_changes.json", result)
    write_text(REPORTS_DIR / "变更清单.md", report_module.render_changes(result))
    summary = result["summary"]
    print(f"变更清单：新增 {summary['added']} / 消失 {summary['removed']} / "
          f"变更 {summary['changed']}（{summary['needs_annotation_review']} 个方向需要复核 1 元区间标注）"
          f"，详见 reports/变更清单.md")


def main():
    parser = argparse.ArgumentParser(description="抓取并整理上海公交线路及站点坐标")
    parser.add_argument("--rebuild-only", action="store_true", help="仅使用已有原始响应重建结果")
    parser.add_argument("--limit", type=int, default=None, help="本次最多请求的线路数")
    parser.add_argument("--retry-line", action="append", default=[], help="清除指定线路旧断点后重试，可重复使用")
    parser.add_argument("--retry-all", action="store_true",
                        help="强制重新请求全部线路，比对后只覆盖有变化的")
    parser.add_argument("--lines-file", type=Path, default=None,
                        help="从文件读取要重抓的线路名清单（每行一条，# 开头为注释）")
    parser.add_argument("--no-changes", action="store_true",
                        help="抓取后不与基线快照对比（不生成变更清单）")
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

    # 人工巡检：重新请求指定的（或全部的）线路。
    # 新响应先落在 _next，与现有 raw 比对后才决定覆盖，避免抓取失败
    # 或高德临时返回异常数据时把好数据冲掉。
    refresh_targets = set()
    if args.retry_all:
        refresh_targets.update(line_names)
    if args.lines_file:
        if not args.lines_file.exists():
            raise SystemExit(f"未找到线路清单文件: {args.lines_file}")
        wanted = read_lines_file(args.lines_file)
        unknown = [name for name in wanted if name not in set(line_names)]
        if unknown:
            print(f"! 清单中有 {len(unknown)} 条线路不在白名单内，已跳过："
                  + "、".join(unknown[:10]))
        refresh_targets.update(name for name in wanted if name in set(line_names))
    if refresh_targets:
        print(f"本次强制重抓 {len(refresh_targets)} 条线路"
              f"（新响应先落 _next，比对后只覆盖有变化的）")
        # 注意这里不把线路从 raw_index 里摘掉：刷新失败时旧数据仍要留在输出里，
        # 不能因为一次网络抖动就让整条线路从数据集里消失。
        for name in refresh_targets:
            state["lines"].pop(name, None)

    print(f"线路白名单 {len(line_names)} 条；已有数据跳过 {len(raw_index)} 条")
    requests_made = 0
    report = None
    refreshed = {}
    try:
        if not args.rebuild_only:
            for position, line_name in enumerate(line_names, 1):
                terminal = state["lines"].get(line_name, {}).get("status") in {"failed", "not_found", "ambiguous"}
                if (line_name in raw_index or terminal) and line_name not in refresh_targets:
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
                        if line_name in refresh_targets:
                            # 巡检线路：先落 _next，等比对后再决定是否覆盖。
                            REFRESH_DIR.mkdir(parents=True, exist_ok=True)
                            next_path = REFRESH_DIR / f"{safe_line_filename(line_name)}.json"
                            atomic_write_json(next_path, candidates)
                            refreshed[line_name] = candidates
                        else:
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
        if refreshed:
            raw_index, refresh_summary = merge_refreshed(line_names, raw_index, refreshed, state)
            print(f"巡检结果：重抓 {refresh_summary['refreshed']} 条，"
                  f"有变化 {len(refresh_summary['changed'])} 条，"
                  f"无变化 {len(refresh_summary['unchanged'])} 条")
            for item in refresh_summary["changed"]:
                print(f"  - {item['line_name']}：{item['reason']}")
            atomic_write_json(OUTPUT_DIR / "refresh_summary.json", refresh_summary)
        report = build_outputs(line_names, raw_index, state)
    if not args.no_changes:
        report_changes()
    concise = report | {"lines": f"{len(report['lines'])} 条明细，见 summary.json"}
    print(json.dumps(concise, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
