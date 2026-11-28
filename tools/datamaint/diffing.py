"""改线监测：把两份快照的差异整理成“本次变更清单”。

对比的是线路方向的三个层面，正好对应数据维护最关心的三件事：

    站点：新增 / 删除 / 改名 / 坐标迁移
    走向：折线是否变化，以及大致偏了多少米
    票价：起步价、总票价、票价类型是否变化

输出结果按线路分组，并标出哪些方向需要人工复核 1 元区间标注
（站点或票价一变，原来手写的区间多半要跟着调整）。
"""

from __future__ import annotations

import difflib
from typing import Any

from .common import (
    distance_meters,
    normalize_stop_name,
    timestamp,
)

# 站序整体平移多少米算“站点被挪了位置”。
STOP_MOVE_THRESHOLD_METERS = 80.0
# 站名相似度达到这个比例，且前后站序相近时，视为“改名”而不是“删一个加一个”。
RENAME_SIMILARITY = 0.6


def _shape_offset_meters(old_shape: list[list[float]], new_shape: list[list[float]]) -> float:
    """新走向相对旧走向的最大偏移（米）。

    快照里的走向是抽稀过的，精度有限，这里只用来回答“偏了很多还是几乎没变”，
    不作为精确测量。
    """
    if not old_shape or not new_shape:
        return 0.0
    import build_map_index

    worst = 0.0
    for lng, lat in new_shape:
        point = (lng, lat)
        best = min(
            build_map_index.perpendicular_distance(point, tuple(old_shape[index]),
                                                   tuple(old_shape[index + 1]))
            for index in range(len(old_shape) - 1)
        ) if len(old_shape) > 1 else distance_meters(lng, lat, old_shape[0][0], old_shape[0][1])
        worst = max(worst, best)
    return worst


def _pair_renames(old_block: list[dict[str, Any]], new_block: list[dict[str, Any]],
                  offset: int) -> tuple[list[dict[str, Any]], list[str], list[str]]:
    """把两段长度不等的站点块尽量配对成“改名”，剩下的算新增/删除。"""
    renames: list[dict[str, Any]] = []
    used_new: set[int] = set()
    for old_index, old_stop in enumerate(old_block):
        old_name = str(old_stop.get("n") or "")
        best_index = -1
        best_score = 0.0
        for new_index, new_stop in enumerate(new_block):
            if new_index in used_new:
                continue
            new_name = str(new_stop.get("n") or "")
            if not old_name or not new_name:
                continue
            score = difflib.SequenceMatcher(None, normalize_stop_name(old_name),
                                            normalize_stop_name(new_name)).ratio()
            if score > best_score:
                best_score = score
                best_index = new_index
        if best_index >= 0 and best_score >= RENAME_SIMILARITY:
            used_new.add(best_index)
            renames.append({
                "index": offset + old_index + 1,
                "from": old_name,
                "to": str(new_block[best_index].get("n") or ""),
                "similarity": round(best_score, 2),
            })
    added = [str(new_block[index].get("n") or "") for index in range(len(new_block))
             if index not in used_new]
    removed = [str(stop.get("n") or "") for stop in old_block
               if str(stop.get("n") or "") not in
               {item["from"] for item in renames}]
    return renames, added, removed


def _diff_stops(old_stops: list[dict[str, Any]], new_stops: list[dict[str, Any]]) -> dict[str, Any]:
    """站点层差异：新增 / 删除 / 改名 / 坐标迁移。"""
    old_names = [str(stop.get("n") or "") for stop in old_stops]
    new_names = [str(stop.get("n") or "") for stop in new_stops]
    matcher = difflib.SequenceMatcher(a=old_names, b=new_names, autojunk=False)

    added: list[str] = []
    removed: list[str] = []
    renames: list[dict[str, Any]] = []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        if tag == "replace":
            block_renames, block_added, block_removed = _pair_renames(
                old_stops[i1:i2], new_stops[j1:j2], i1)
            renames.extend(block_renames)
            added.extend(block_added)
            removed.extend(block_removed)
        elif tag == "delete":
            removed.extend(old_names[i1:i2])
        elif tag == "insert":
            added.extend(new_names[j1:j2])

    moved: list[dict[str, Any]] = []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag != "equal":
            continue
        for offset in range(i2 - i1):
            old_stop = old_stops[i1 + offset]
            new_stop = new_stops[j1 + offset]
            gap = distance_meters(old_stop.get("x"), old_stop.get("y"),
                                  new_stop.get("x"), new_stop.get("y"))
            if gap > STOP_MOVE_THRESHOLD_METERS:
                moved.append({
                    "name": str(new_stop.get("n") or ""),
                    "from": [old_stop.get("x"), old_stop.get("y")],
                    "to": [new_stop.get("x"), new_stop.get("y")],
                    "distance": round(gap),
                })

    return {
        "old_count": len(old_stops),
        "new_count": len(new_stops),
        "added": added,
        "removed": removed,
        "renamed": renames,
        "moved": moved,
    }


def _diff_fare(old: dict[str, Any], new: dict[str, Any]) -> dict[str, Any] | None:
    fields = ("basic_price", "total_price", "fare_type")
    differences = {}
    for field in fields:
        before = old.get(field)
        after = new.get(field)
        if str(before) != str(after):
            differences[field] = {"before": before, "after": after}
    return differences or None


def _compare_route(old: dict[str, Any], new: dict[str, Any]) -> dict[str, Any] | None:
    """比较同一个方向的线路；没有变化时返回 None。"""
    changes: list[dict[str, Any]] = []

    stop_diff = _diff_stops(old.get("stops") or [], new.get("stops") or [])
    if stop_diff["added"] or stop_diff["removed"] or stop_diff["renamed"] or stop_diff["moved"]:
        changes.append({"kind": "stops", "detail": stop_diff})

    if str(old.get("polyline_sha")) != str(new.get("polyline_sha")):
        offset = _shape_offset_meters(old.get("shape") or [], new.get("shape") or [])
        changes.append({
            "kind": "geometry",
            "detail": {
                "changed": True,
                "old_points": old.get("polyline_points"),
                "new_points": new.get("polyline_points"),
                "offset_meters": round(offset),
            },
        })

    fare_diff = _diff_fare(old, new)
    if fare_diff:
        changes.append({"kind": "fare", "detail": fare_diff})

    if (str(old.get("start_stop")) != str(new.get("start_stop"))
            or str(old.get("end_stop")) != str(new.get("end_stop"))):
        changes.append({
            "kind": "endpoints",
            "detail": {
                "before": {"start_stop": old.get("start_stop"), "end_stop": old.get("end_stop")},
                "after": {"start_stop": new.get("start_stop"), "end_stop": new.get("end_stop")},
            },
        })

    if not changes:
        return None

    kinds = {change["kind"] for change in changes}
    severity = "high" if (kinds & {"stops", "fare", "endpoints"}) else "medium"
    return {
        "route_key": f"{new.get('line', '')}|{new.get('id', '')}",
        "line": new.get("line", ""),
        "direction": new.get("direction", ""),
        "end_stop": new.get("end_stop", ""),
        "status": "changed",
        "severity": severity,
        "changes": changes,
        # 站点或票价变了，1 元区间标注大概率要跟着调整。
        "needs_annotation_review": severity == "high",
    }


def diff_snapshots(before: dict[str, Any], after: dict[str, Any]) -> dict[str, Any]:
    """对比两份快照，产出变更清单。"""
    old_routes = before.get("routes") or {}
    new_routes = after.get("routes") or {}
    entries: list[dict[str, Any]] = []

    for key in sorted(set(old_routes) | set(new_routes)):
        old = old_routes.get(key)
        new = new_routes.get(key)
        if old is None:
            entries.append({
                "route_key": key,
                "line": new.get("line", ""),
                "direction": new.get("direction", ""),
                "end_stop": new.get("end_stop", ""),
                "status": "added",
                "severity": "high",
                "changes": [{
                    "kind": "stops",
                    "detail": {"old_count": 0, "new_count": len(new.get("stops") or []),
                               "added": [str(stop.get("n") or "") for stop in new.get("stops") or []],
                               "removed": [], "renamed": [], "moved": []},
                }],
                "needs_annotation_review": True,
            })
            continue
        if new is None:
            entries.append({
                "route_key": key,
                "line": old.get("line", ""),
                "direction": old.get("direction", ""),
                "end_stop": old.get("end_stop", ""),
                "status": "removed",
                "severity": "high",
                "changes": [{
                    "kind": "stops",
                    "detail": {"old_count": len(old.get("stops") or []), "new_count": 0,
                               "added": [], "removed": [str(stop.get("n") or "")
                                                        for stop in old.get("stops") or []],
                               "renamed": [], "moved": []},
                }],
                "needs_annotation_review": True,
            })
            continue
        compared = _compare_route(old, new)
        if compared:
            entries.append(compared)

    grouped: dict[str, list[dict[str, Any]]] = {}
    for entry in entries:
        grouped.setdefault(entry.get("line") or "(未命名线路)", []).append(entry)

    summary = {
        "added": sum(1 for entry in entries if entry["status"] == "added"),
        "removed": sum(1 for entry in entries if entry["status"] == "removed"),
        "changed": sum(1 for entry in entries if entry["status"] == "changed"),
        "high_severity": sum(1 for entry in entries if entry.get("severity") == "high"),
        "needs_annotation_review": sum(1 for entry in entries if entry.get("needs_annotation_review")),
        "changed_lines": len(grouped),
        "total_directions": len(new_routes),
    }
    return {
        "version": 1,
        "generated_at": timestamp(),
        "before": {"captured_at": before.get("captured_at"), "source": before.get("source"),
                   "route_count": before.get("route_count")},
        "after": {"captured_at": after.get("captured_at"), "source": after.get("source"),
                  "route_count": after.get("route_count")},
        "summary": summary,
        "lines": [
            {"line": line_name, "directions": directions}
            for line_name, directions in sorted(grouped.items())
        ],
    }
