"""将人工录入的“每站1元最远到站” TXT 转换为地图可用 JSON。

原始线路和站点数据始终保留；本脚本只生成可视化过滤所需的派生数据。
"""

from __future__ import annotations

import json
import re
from collections import defaultdict
from pathlib import Path
from typing import Any

from utils.amap_api import atomic_write_json


ROOT = Path(__file__).resolve().parent
ROUTES_FILE = ROOT / "data" / "processed" / "eligible_routes.json"
ENTRY_DIR = ROOT / "一元起步线路区间录入" / "processed"
OUTPUT_FILE = ROOT / "data" / "processed" / "fare_intervals.json"
UNANNOTATED_FILE = ROOT / "data" / "processed" / "unannotated_fare_routes.json"
REVIEW_FILE = ROOT / "data" / "processed" / "fare_interval_review.json"

HEADING_RE = re.compile(r"^(.*?)\s+方向：(.*?)\s+各站及此站1元最远到站区间\s*$")
ROW_RE = re.compile(r"^(\d+)\.(.*)$")


def route_key(route: dict[str, Any]) -> str:
    return f"{route.get('source_line_name', '')}|{route.get('amap_line_id', '')}"


def relative(path: Path) -> str:
    try:
        return str(path.relative_to(ROOT))
    except ValueError:
        return str(path)


def parse_file(path: Path) -> tuple[str, str, dict[int, str]]:
    lines = path.read_text(encoding="utf-8-sig").splitlines()
    if not lines:
        raise ValueError("文件为空")
    heading = HEADING_RE.fullmatch(lines[0].strip())
    if not heading:
        raise ValueError("首行标题格式不正确")
    rows: dict[int, str] = {}
    for line_number, line in enumerate(lines[1:], 2):
        if not line.strip():
            continue
        match = ROW_RE.fullmatch(line.strip())
        if not match:
            raise ValueError(f"第 {line_number} 行格式不正确")
        sequence = int(match.group(1))
        if sequence in rows:
            raise ValueError(f"站序 {sequence} 重复")
        rows[sequence] = match.group(2).strip()
    return heading.group(1).strip(), heading.group(2).strip(), rows


def candidate_score(route: dict[str, Any], rows: dict[int, str]) -> tuple[int, int]:
    stops = route.get("stops") or []
    exact = 0
    prefix = 0
    for sequence, text in rows.items():
        if not 1 <= sequence <= len(stops):
            continue
        name = str(stops[sequence - 1].get("name", "")).strip()
        if text == name:
            exact += 1
        elif re.match(rf"^{re.escape(name)}\s+", text):
            prefix += 1
    return exact + prefix, int(len(rows) == len(stops))


def choose_route(
    line_name: str,
    end_stop: str,
    rows: dict[int, str],
    routes_by_direction: dict[tuple[str, str], list[dict[str, Any]]],
) -> dict[str, Any]:
    candidates = routes_by_direction.get((line_name, end_stop), [])
    if not candidates:
        raise ValueError(f"未找到线路方向：{line_name} -> {end_stop}")
    ranked = sorted(((candidate_score(route, rows), route) for route in candidates),
                    key=lambda item: item[0], reverse=True)
    if len(ranked) > 1 and ranked[0][0] == ranked[1][0]:
        raise ValueError(f"存在多个无法唯一匹配的线路方向：{line_name} -> {end_stop}")
    return ranked[0][1]


def contiguous_runs(segment_indexes: set[int]) -> list[dict[str, int]]:
    """连续路段用 1 基站序表示，例如索引 0,1 => 第1站至第3站。"""
    if not segment_indexes:
        return []
    ordered = sorted(segment_indexes)
    runs: list[dict[str, int]] = []
    start = previous = ordered[0]
    for index in ordered[1:]:
        if index != previous + 1:
            runs.append({"from_sequence": start + 1, "to_sequence": previous + 2})
            start = index
        previous = index
    runs.append({"from_sequence": start + 1, "to_sequence": previous + 2})
    return runs


def build_entry(route: dict[str, Any], rows: dict[int, str], source: Path) -> dict[str, Any]:
    stops = route.get("stops") or []
    errors: list[str] = []
    parsed_stops: list[dict[str, Any]] = []
    visible_segments: set[int] = set()

    unexpected = sorted(sequence for sequence in rows if not 1 <= sequence <= len(stops))
    if unexpected:
        errors.append(f"存在超出站点数的站序: {unexpected}")

    for index, stop in enumerate(stops):
        sequence = index + 1
        origin = str(stop.get("name", "")).strip()
        if sequence not in rows:
            errors.append(f"缺少第 {sequence} 站 {origin}")
            parsed_stops.append({"sequence": sequence, "name": origin,
                                 "farthest_sequence": None, "farthest_stop": None})
            continue
        text = rows[sequence]
        match = re.fullmatch(rf"{re.escape(origin)}(?:\s+(.*))?", text)
        if not match:
            errors.append(f"第 {sequence} 站名不匹配：期望 {origin}，实际 {text}")
            parsed_stops.append({"sequence": sequence, "name": origin,
                                 "farthest_sequence": None, "farthest_stop": None})
            continue
        destination = (match.group(1) or "").strip()
        farthest_index: int | None = None
        if destination:
            matches = [candidate for candidate in range(index + 1, len(stops))
                       if str(stops[candidate].get("name", "")).strip() == destination]
            if matches:
                # 环线可能有重名站；“最远到站”取后方最远的同名站。
                farthest_index = matches[-1]
                visible_segments.update(range(index, farthest_index))
            else:
                errors.append(f"第 {sequence} 站 {origin} 的最远到站无法在后续站点中匹配：{destination}")
        parsed_stops.append({
            "sequence": sequence,
            "name": origin,
            "farthest_sequence": farthest_index + 1 if farthest_index is not None else None,
            "farthest_stop": destination or None,
        })

    if errors:
        raise ValueError("；".join(errors))

    visible_stop_sequences = sorted({index + 1 for segment in visible_segments
                                     for index in (segment, segment + 1)})
    return {
        "route_key": route_key(route),
        "source_line_name": route.get("source_line_name", ""),
        "amap_line_id": route.get("amap_line_id", ""),
        "direction": route.get("direction", ""),
        "start_stop": route.get("start_stop", ""),
        "end_stop": route.get("end_stop", ""),
        "source_file": relative(source),
        "stops": parsed_stops,
        "visible_stop_sequences": visible_stop_sequences,
        "visible_runs": contiguous_runs(visible_segments),
    }


def build() -> dict[str, int]:
    routes = json.loads(ROUTES_FILE.read_text(encoding="utf-8"))
    variable_routes = [route for route in routes if route.get("fare_type") == "starts_at_one"]
    routes_by_direction: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for route in variable_routes:
        routes_by_direction[(str(route.get("source_line_name", "")).strip(),
                             str(route.get("end_stop", "")).strip())].append(route)

    entries: dict[str, dict[str, Any]] = {}
    review: list[dict[str, Any]] = []
    for path in sorted(ENTRY_DIR.glob("*.txt")):
        try:
            line_name, end_stop, rows = parse_file(path)
            route = choose_route(line_name, end_stop, rows, routes_by_direction)
            key = route_key(route)
            if key in entries:
                raise ValueError(f"该方向已由 {entries[key]['source_file']} 录入")
            entries[key] = build_entry(route, rows, path)
        except (OSError, UnicodeError, ValueError) as exc:
            review.append({"source_file": relative(path), "error": str(exc)})

    unannotated = [route for route in variable_routes if route_key(route) not in entries]
    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for route in unannotated:
        grouped[str(route.get("source_line_name", ""))].append({
            "route_key": route_key(route),
            "amap_line_id": route.get("amap_line_id", ""),
            "direction": route.get("direction", ""),
            "start_stop": route.get("start_stop", ""),
            "end_stop": route.get("end_stop", ""),
            "stop_count": len(route.get("stops") or []),
            "expected_txt": f"{route.get('source_line_name', '')} 方向：{route.get('end_stop', '')}.txt",
        })

    fare_payload = {
        "version": 1,
        "annotated_direction_count": len(entries),
        "directions": list(entries.values()),
    }
    unannotated_payload = {
        "version": 1,
        "variable_fare_direction_count": len(variable_routes),
        "annotated_direction_count": len(entries),
        "unannotated_direction_count": len(unannotated),
        "unannotated_line_count": len(grouped),
        "lines": [
            {"line_name": line_name, "missing_direction_count": len(directions),
             "directions": directions}
            for line_name, directions in sorted(grouped.items())
        ],
    }
    review_payload = {
        "version": 1,
        "processed_txt_count": len(list(ENTRY_DIR.glob("*.txt"))),
        "valid_direction_count": len(entries),
        "review_required_count": len(review),
        "items": review,
    }
    atomic_write_json(OUTPUT_FILE, fare_payload)
    atomic_write_json(UNANNOTATED_FILE, unannotated_payload)
    atomic_write_json(REVIEW_FILE, review_payload)
    return {
        "variable_fare_directions": len(variable_routes),
        "annotated_directions": len(entries),
        "unannotated_directions": len(unannotated),
        "unannotated_lines": len(grouped),
        "review_required": len(review),
    }


def main() -> None:
    print(json.dumps(build(), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
