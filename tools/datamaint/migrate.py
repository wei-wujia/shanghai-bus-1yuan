"""改线后的区间自动迁移：把旧标注映射到新的站序上。

改线之后，最容易出错的不是站点数据，而是人手工写的那份“每站 1 元最远到站”。
站点顺序一变，原来第 8 站写的区间就可能落到第 9 站头上，地图上就会画错。

这里的做法是：

1. 从人工录入文件（`一元起步线路区间录入/processed/*.txt`）读出旧标注；
2. 用站名对齐新旧站序，改过名的站再用坐标兜底；
3. 把“最远到站”重新解析到新站序上——原来的最远站还在，就跟着它走；
4. 新增的站留空，标成“待人工补录”，由人来确认。

产物是同样格式的录入文件，先写到 `migrated/` 供人比对，确认后再 `--apply`
覆盖 `processed/`。
"""

from __future__ import annotations

import difflib
import re
import shutil
import sys
import time
from pathlib import Path
from typing import Any, Iterable

# 让本模块能导入项目根目录的 utils（文件名清洗与 serve_bus_tool 口径保持一致）。
_TOOLS_DIR = Path(__file__).resolve().parents[1]
_ROOT = Path(__file__).resolve().parents[2]
for _path in (_TOOLS_DIR, _ROOT):
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))

from utils.amap_api import safe_line_filename

from .common import (
    ENTRY_DIR,
    MIGRATED_DIR,
    distance_meters,
    normalize_stop_name,
    relative,
    route_key,
    timestamp,
    write_text,
)

HEADING_RE = re.compile(r"^(.*?)\s+方向：(.*?)\s+各站及此站1元最远到站区间\s*$")
ROW_RE = re.compile(r"^(\d+)\.(.*)$")

# 站名对不上时，用坐标兜底的容差（米）。
COORDINATE_MATCH_METERS = 150.0
# 站名相似度到这个程度且站序相邻，视为“改了名的同一个站”。
FUZZY_NAME_RATIO = 0.75


def parse_entry_file(path: Path) -> tuple[str, str, dict[int, str]]:
    """解析一个录入文件：返回 (线路名, 方向终点, {站序: 行文本})。"""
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


def split_row(text: str, known_names: Iterable[str]) -> tuple[str, str | None]:
    """把一行拆成 (本站名, 最远到站名)。

    站名里可能带空格，所以不能简单按第一个空格切；这里挑“能被已知站名整段
    匹配的最长前缀”当本站名，剩下的就是最远到站。
    """
    known = set(known_names)
    if " " not in text:
        return text, None
    best_origin = None
    for index, char in enumerate(text):
        if char != " ":
            continue
        prefix = text[:index]
        if prefix in known:
            best_origin = prefix
    if best_origin is None:
        head, _, tail = text.partition(" ")
        return head, (tail.strip() or None)
    remainder = text[len(best_origin):].strip()
    return best_origin, (remainder or None)


def _candidate_score(route: dict[str, Any], origins: list[str]) -> tuple[int, int]:
    """候选方向打分：录入的站名与候选线路的站名对得越多越可能是它。"""
    names = {normalize_stop_name(stop.get("name")) for stop in route.get("stops") or []}
    matched = sum(1 for origin in origins if normalize_stop_name(origin) in names)
    return matched, len(route.get("stops") or [])


def _align(old_names: list[str], new_names: list[str]) -> dict[int, int]:
    """按站名对齐新旧站序，返回 {旧站序: 新站序}。"""
    mapping: dict[int, int] = {}
    matcher = difflib.SequenceMatcher(
        a=[normalize_stop_name(name) for name in old_names],
        b=[normalize_stop_name(name) for name in new_names],
        autojunk=False)
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag != "equal":
            continue
        for offset in range(i2 - i1):
            mapping[i1 + offset] = j1 + offset
    return mapping


def _fill_by_coordinates(mapping: dict[int, int], old_stops: list[dict[str, Any]],
                         new_stops: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """站名对不上的旧站，用坐标就近匹配新站。"""
    notes: list[dict[str, Any]] = []
    used = set(mapping.values())
    for old_index, old_stop in enumerate(old_stops):
        if old_index in mapping:
            continue
        best_index = -1
        best_distance = COORDINATE_MATCH_METERS
        for new_index, new_stop in enumerate(new_stops):
            if new_index in used:
                continue
            gap = distance_meters(old_stop.get("x"), old_stop.get("y"),
                                  new_stop.get("x"), new_stop.get("y"))
            if gap <= best_distance:
                best_distance = gap
                best_index = new_index
        if best_index >= 0:
            used.add(best_index)
            mapping[old_index] = best_index
            notes.append({
                "kind": "matched_by_coordinate",
                "old_stop": old_stops[old_index].get("n"),
                "new_stop": new_stops[best_index].get("n"),
                "distance": round(best_distance),
            })
    return notes


def _fill_by_similarity(mapping: dict[int, int], old_names: list[str],
                         new_names: list[str]) -> list[dict[str, Any]]:
    """剩下的旧站按站名相似度匹配（多半是改了名的同一个站）。"""
    notes: list[dict[str, Any]] = []
    used = set(mapping.values())
    for old_index, old_name in enumerate(old_names):
        if old_index in mapping:
            continue
        best_index = -1
        best_score = FUZZY_NAME_RATIO
        for new_index, new_name in enumerate(new_names):
            if new_index in used:
                continue
            score = difflib.SequenceMatcher(None, normalize_stop_name(old_name),
                                            normalize_stop_name(new_name)).ratio()
            if score > best_score:
                best_score = score
                best_index = new_index
        if best_index >= 0:
            used.add(best_index)
            mapping[old_index] = best_index
            notes.append({
                "kind": "matched_by_name",
                "old_stop": old_name,
                "new_stop": new_names[best_index],
                "similarity": round(best_score, 2),
            })
    return notes


def _resolve_farthest(farthest_name: str | None, new_stops: list[dict[str, Any]],
                      start: int) -> tuple[str | None, str | None]:
    """把“最远到站”解析到新站序上，返回 (站名, 说明)。"""
    if not farthest_name:
        return None, None
    positions = [index for index, stop in enumerate(new_stops)
                 if str(stop.get("name") or "") == farthest_name and index > start]
    if positions:
        # 环线可能有重名站，最远到站取后方最远的同名站（与录入脚本口径一致）。
        return str(new_stops[positions[-1]].get("name") or ""), None
    return None, f"最远到站“{farthest_name}”已不在新站序中"


def render_entry_file(line_name: str, end_stop: str, rows: list[tuple[str, str | None]]) -> str:
    """生成与人工录入文件完全一致的格式（UTF-8 BOM + LF）。"""
    lines = [f"{line_name} 方向：{end_stop} 各站及此站1元最远到站区间"]
    for sequence, (origin, farthest) in enumerate(rows, 1):
        suffix = f" {farthest}" if farthest else ""
        lines.append(f"{sequence}.{origin}{suffix}")
    return "\ufeff" + "\n".join(lines) + "\n"


def _source_label(path: Path, source_label: str | None) -> str:
    """报告里显示的来源：给了 source_label 就用它，否则显示仓库内相对路径。"""
    if source_label:
        return f"{source_label}/{Path(path).name}"
    return relative(path)


def _old_stops_from_snapshot(snapshot: dict[str, Any] | None,
                             key: str) -> list[dict[str, Any]]:
    if not snapshot:
        return []
    route = (snapshot.get("routes") or {}).get(key)
    if not route:
        return []
    return list(route.get("stops") or [])


def plan_migration(routes: list[dict[str, Any]], entry_dir: Path = ENTRY_DIR,
                   *, snapshot: dict[str, Any] | None = None,
                   source_label: str | None = None) -> dict[str, Any]:
    """生成迁移方案（不写文件）。

    `source_label` 用于报告里的来源标注，例如从 git 历史取旧标注时写成
    `git:f56d65d`，避免报告里出现临时目录路径。
    """
    route_index = {route_key(route): route for route in routes if isinstance(route, dict)}
    by_endpoint: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for route in route_index.values():
        key = (str(route.get("source_line_name") or ""), str(route.get("end_stop") or ""))
        by_endpoint.setdefault(key, []).append(route)

    directions: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []

    for path in sorted(Path(entry_dir).glob("*.txt")):
        try:
            line_name, end_stop, rows = parse_entry_file(path)
        except (OSError, UnicodeError, ValueError) as exc:
            skipped.append({"source_file": _source_label(path, source_label),
                            "reason": str(exc)})
            continue

        candidates = by_endpoint.get((line_name, end_stop), [])
        if not candidates:
            skipped.append({"source_file": _source_label(path, source_label),
                            "reason": f"当前线路数据里没有“{line_name} -> {end_stop}”这个方向"})
            continue

        known_names: set[str] = set()
        for route in candidates:
            known_names.update(str(stop.get("name") or "") for stop in route.get("stops") or [])
        # 录入文件的站序转成 0 基列表，后续对齐、映射都按下标处理。
        old_list = []
        for sequence in sorted(rows):
            origin, farthest = split_row(rows[sequence], known_names)
            old_list.append((origin, farthest))
        old_names = [origin for origin, _ in old_list]

        route = max(candidates, key=lambda item: _candidate_score(item, old_names))
        score, _ = _candidate_score(route, old_names)
        if len(candidates) > 1 and score == 0:
            skipped.append({"source_file": _source_label(path, source_label),
                            "reason": "多个候选方向都无法与录入文件对应，需要人工确认"})
            continue

        new_stops = route.get("stops") or []
        new_names = [str(stop.get("name") or "") for stop in new_stops]

        if old_names == new_names:
            skipped.append({"source_file": _source_label(path, source_label), "reason": "站序未变化，无需迁移"})
            continue

        mapping = _align(old_names, new_names)
        old_stops = _old_stops_from_snapshot(snapshot, route_key(route))
        notes = _fill_by_coordinates(mapping, old_stops, new_stops)
        notes.extend(_fill_by_similarity(mapping, old_names, new_names))

        inverse = {new_index: old_index for old_index, new_index in mapping.items()}

        migrated_rows: list[tuple[str, str | None]] = []
        pending: list[str] = []
        unresolved: list[dict[str, Any]] = []
        for new_index, stop in enumerate(new_stops):
            origin = str(stop.get("name") or "")
            old_index = inverse.get(new_index)
            if old_index is None:
                pending.append(origin)
                migrated_rows.append((origin, None))
                continue
            farthest_name = old_list[old_index][1]
            resolved, problem = _resolve_farthest(farthest_name, new_stops, new_index)
            if problem and farthest_name:
                unresolved.append({"sequence": new_index + 1, "stop": origin,
                                   "old_farthest": farthest_name, "reason": problem})
            migrated_rows.append((origin, resolved))

        dropped = [old_names[index] for index in range(len(old_names)) if index not in mapping]

        directions.append({
            "route_key": route_key(route),
            "line": line_name,
            "direction": route.get("direction"),
            "end_stop": end_stop,
            "source_file": _source_label(path, source_label),
            "old_stop_count": len(old_names),
            "new_stop_count": len(new_names),
            "mapped_count": len(mapping),
            "renamed_notes": notes,
            "pending_stops": pending,
            "unresolved_farthests": unresolved,
            "dropped_stops": dropped,
            "rows": migrated_rows,
        })

    return {
        "version": 1,
        "generated_at": timestamp(),
        "summary": {
            "entry_files": len(list(Path(entry_dir).glob("*.txt"))),
            "migrated_directions": len(directions),
            "skipped": len(skipped),
            "pending_stops": sum(len(item["pending_stops"]) for item in directions),
            "unresolved_farthests": sum(len(item["unresolved_farthests"]) for item in directions),
        },
        "directions": directions,
        "skipped": skipped,
    }


def migrated_file_name(direction: dict[str, Any]) -> str:
    """录入文件名与 serve_bus_tool 的清洗口径一致。

    线路名可能含 Windows 非法字符（真实存在：「1675路/乐兴线」「保税区4号线/
    自贸区4号线」），不清洗会拼出子目录路径——write_text 还会把子目录顺手建出来，
    文件静默写错位置。全角替换后与 serve 保存的文件名互相对得上。
    """
    line = safe_line_filename(str(direction.get("line", "")))
    end_stop = safe_line_filename(str(direction.get("end_stop", "")))
    return f"{line} 方向：{end_stop}.txt"


def write_migrated_files(plan: dict[str, Any], target_dir: Path = MIGRATED_DIR,
                         *, apply: bool = False) -> list[Path]:
    """把迁移结果写成录入文件。apply=True 时覆盖人工录入目录，覆盖前备份。"""
    written: list[Path] = []
    target_dir = Path(target_dir)
    for direction in plan.get("directions") or []:
        file_name = migrated_file_name(direction)
        path = target_dir / file_name
        write_text(path, render_entry_file(direction["line"], direction["end_stop"],
                                            direction["rows"]))
        written.append(path)
    if apply:
        # 覆盖人工数据前把将被替换的文件备份到带时间戳的目录，误操作可整目录找回。
        backup_dir = Path(ENTRY_DIR).parent / f"processed-backup-{time.strftime('%Y%m%d-%H%M%S')}"
        backed_up = 0
        for direction in plan.get("directions") or []:
            file_name = migrated_file_name(direction)
            path = Path(ENTRY_DIR) / file_name
            if path.exists():
                backup_dir.mkdir(parents=True, exist_ok=True)
                shutil.copy2(path, backup_dir / file_name)
                backed_up += 1
            write_text(path, render_entry_file(direction["line"], direction["end_stop"],
                                                direction["rows"]))
        if backed_up:
            print(f"已备份 {backed_up} 个被覆盖的人工录入文件到 {backup_dir}")
    return written
