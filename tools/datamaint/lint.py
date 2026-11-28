"""标注一致性校验：检查人工录入的 1 元区间是否自洽、是否与线路数据对得上。

默认校验四类，对应数据维护时最常踩的坑：

    1. 标注是否与当前线路对得上——改线之后站点顺序变了，旧标注如果没迁移，
       这里会直接报出来（区间迁移工具就是用来修这一条的）
    2. 是否与票价字段矛盾——区间长度换算出来的“每元里程”与票价字段对不上；
       另查起步价大于总票价、总票价缺失等票价字段问题
    3. 哪些站还没标注——空着的区间需要人工补录
    4. 标注口径本身——“1 元最远到站”必须晚于本站，最远 ≤ 本站的标注前端
       会静默当无区间，这里直接报错

「1 元最远到站」的口径（三处消费端一致）：每站标注 1 基的最远到站站序，必须
严格大于本站站序。“只能坐到下一站”（最远 = 本站 + 1，起步价只覆盖一站）是
合法标注，当前数据里真实存在，地图绘制、出行规划、1 元可达高亮都会正常采纳；
最远 ≤ 本站等价于“无区间”，属无效标注。

另有三项检查按实际运营口径并不成立，默认**不启用**：

    * 反向区间是否对称——同一线路的两个方向未必走同一段物理路（绕行、单向运行、
      招呼站位置差异都会让两边对不上），不对称是常态，不算标注错误。
    * 1 元区间是否单调——上下车客流、区间重叠、末段收敛都会让区间变短，
      真实数据里不单调很常见。

这两项保留为可选检查：需要排查时用 `--check-symmetry` / `--check-monotonic` 打开。
"""

from __future__ import annotations

from collections import defaultdict
from typing import Any

from .common import (
    cumulative_distances,
    normalize_stop_name,
    route_key,
    timestamp,
)

# 1 元区间换算出的里程，超过“每元里程”的这个倍数就认为与票价字段矛盾。
# 实测现有数据的最大值约 2.3 倍，沪朱高速“第 2 站标到普安路”时是 10.6 倍。
FARE_REACH_RATIO = 3.0
# 反向校验要求两个方向的同名站至少对上这么多比例，否则认为无法比对。
SYMMETRY_MIN_MATCH_RATIO = 0.5
# 站点位置变化的判定阈值（米），与改线监测保持一致。
STOP_MOVE_THRESHOLD_METERS = 80.0


def _issue(code: str, severity: str, message: str, **fields: Any) -> dict[str, Any]:
    issue = {"code": code, "severity": severity, "message": message}
    issue.update(fields)
    return issue


def _window_far(entry: dict[str, Any], position: int) -> int:
    """某站 1 元最远能到的站序；空区间按“只能到自己”处理。"""
    for stop in entry.get("stops") or []:
        if int(stop.get("sequence") or 0) == position:
            farthest = stop.get("farthest_sequence")
            return int(farthest) if farthest else position
    return position


def _entry_stops(entry: dict[str, Any]) -> list[dict[str, Any]]:
    return sorted((stop for stop in entry.get("stops") or [] if isinstance(stop, dict)),
                  key=lambda stop: int(stop.get("sequence") or 0))


def _name_positions(stops: list[dict[str, Any]], name_key: str) -> dict[str, list[int]]:
    positions: dict[str, list[int]] = defaultdict(list)
    for index, stop in enumerate(stops, 1):
        positions[str(stop.get(name_key) or "")].append(index)
    return positions


def check_stale(entry: dict[str, Any], route: dict[str, Any]) -> list[dict[str, Any]]:
    """标注与当前线路站点是否还对得上（改线后未迁移就会在这里暴露）。"""
    issues: list[dict[str, Any]] = []
    route_stops = route.get("stops") or []
    route_names = [str(stop.get("name") or "") for stop in route_stops]
    route_positions = _name_positions(route_stops, "name")
    normalized_positions: dict[str, list[int]] = defaultdict(list)
    for index, name in enumerate(route_names, 1):
        normalized_positions[normalize_stop_name(name)].append(index)

    mismatched: list[dict[str, Any]] = []
    for stop in _entry_stops(entry):
        sequence = int(stop.get("sequence") or 0)
        name = str(stop.get("name") or "")
        if sequence < 1 or sequence > len(route_names):
            mismatched.append({"sequence": sequence, "name": name, "reason": "站序超出线路站点数"})
            continue
        if route_names[sequence - 1] != name:
            candidates = route_positions.get(name) or normalized_positions.get(normalize_stop_name(name)) or []
            mismatched.append({
                "sequence": sequence,
                "name": name,
                "current_name": route_names[sequence - 1],
                "matched_positions": candidates,
                "reason": "站名与当前线路不一致",
            })
    if mismatched:
        issues.append(_issue(
            "stale_annotation", "error",
            f"{len(mismatched)} 个站与当前线路对不上，标注可能未随改线迁移",
            route_key=entry.get("route_key"), line=entry.get("source_line_name"),
            direction=entry.get("direction"), details={"mismatches": mismatched},
        ))

    # 最远到站名必须能在当前线路的后续站点里找到，否则说明区间指向了已撤销的站。
    for stop in _entry_stops(entry):
        farthest_name = stop.get("farthest_stop")
        if not farthest_name:
            continue
        candidates = route_positions.get(str(farthest_name)) or []
        if not candidates:
            issues.append(_issue(
                "stale_farthest", "error",
                f"第 {stop.get('sequence')} 站的最远到站“{farthest_name}”已不在当前线路中",
                route_key=entry.get("route_key"), line=entry.get("source_line_name"),
                direction=entry.get("direction"),
                details={"sequence": stop.get("sequence"), "farthest_stop": farthest_name},
            ))
    return issues


def check_monotonic_range(entry: dict[str, Any]) -> list[dict[str, Any]]:
    """1 元区间是否单调：越往后上车，最远能到的站不会变近。

    可选检查，默认不启用。空区间按“只能到自己”参与比较——如果上一站 1 元能坐
    5 站，那么中间那站至少要能坐到下一站，区间一旦变短或变空就说明标注自相矛盾。
    现实中上下车客流、末段收敛都会让区间变短，因此这条只作参考。
    """
    issues: list[dict[str, Any]] = []
    previous = 0
    previous_stop: dict[str, Any] | None = None
    for stop in _entry_stops(entry):
        farthest = stop.get("farthest_sequence")
        effective = int(farthest) if farthest else int(stop.get("sequence") or 0)
        if effective < previous:
            issues.append(_issue(
                "non_monotonic", "error",
                f"第 {stop.get('sequence')} 站“{stop.get('name')}”的 1 元最远站序 "
                f"{effective} 小于上一站的 {previous}，区间不是单调的",
                route_key=entry.get("route_key"), line=entry.get("source_line_name"),
                direction=entry.get("direction"),
                details={
                    "sequence": stop.get("sequence"),
                    "stop": stop.get("name"),
                    "farthest_sequence": effective,
                    "previous_sequence": previous,
                    "previous_stop": (previous_stop or {}).get("name"),
                },
            ))
        previous = effective
        previous_stop = stop
    return issues


def check_fare_conflicts(entry: dict[str, Any], route: dict[str, Any]) -> list[dict[str, Any]]:
    """标注与票价字段是否矛盾。"""
    issues: list[dict[str, Any]] = []
    fare_type = str(route.get("fare_type") or "")
    basic_price = str(route.get("basic_price") or "").strip()
    total_price = str(route.get("total_price") or "").strip()

    if fare_type in {"fixed_one", "fixed_zero"}:
        issues.append(_issue(
            "fare_conflict_fixed", "error",
            f"该方向是{'固定 1 元' if fare_type == 'fixed_one' else '免费'}线路，"
            f"不应再逐站标注 1 元区间",
            route_key=entry.get("route_key"), line=entry.get("source_line_name"),
            direction=entry.get("direction"),
            details={"fare_type": fare_type, "basic_price": basic_price,
                     "total_price": total_price},
        ))
        return issues

    if basic_price and basic_price != "1":
        issues.append(_issue(
            "fare_conflict_basic_price", "error",
            f"起步价是 {basic_price} 元，与“1 元最远到站”的标注矛盾",
            route_key=entry.get("route_key"), line=entry.get("source_line_name"),
            direction=entry.get("direction"),
            details={"basic_price": basic_price, "total_price": total_price},
        ))

    # 起步价大于总票价是票价字段自相矛盾，与逐站标注无关，顺手在这里拦下。
    try:
        basic_value = float(basic_price)
    except (TypeError, ValueError):
        basic_value = None
    try:
        total_value = float(total_price)
    except (TypeError, ValueError):
        total_value = None
    if (basic_value is not None and total_value is not None
            and basic_value > total_value):
        issues.append(_issue(
            "fare_conflict_basic_gt_total", "error",
            f"起步价 {basic_price} 元大于总票价 {total_price} 元，票价字段自相矛盾",
            route_key=entry.get("route_key"), line=entry.get("source_line_name"),
            direction=entry.get("direction"),
            details={"basic_price": basic_price, "total_price": total_price},
        ))

    # 用“全程里程 / 总票价”估出每元里程，再看某个 1 元区间是不是长得离谱。
    stops = route.get("stops") or []
    try:
        price = float(total_price)
    except (TypeError, ValueError):
        price = 0.0
    if len(stops) < 2:
        return issues
    if price <= 1:
        # 能走到这里的只剩两种情况：固定 0/1 元（上面已报 fare_conflict_fixed），
        # 以及总票价缺失或不是数字。全程恰好 1 元时每元里程等于全程，区间不可能
        # 更长，里程法没有判别力；缺失则明确提醒，不再静默跳过。
        issues.append(_issue(
            "fare_conflict_missing_total", "warning",
            f"该方向总票价为“{total_price or '空'}”，每元里程法无法校验 1 元区间，请人工核对",
            route_key=entry.get("route_key"), line=entry.get("source_line_name"),
            direction=entry.get("direction"),
            details={"fare_type": fare_type, "basic_price": basic_price,
                     "total_price": total_price},
        ))
        return issues
    cumulative = cumulative_distances(stops)
    total_distance = cumulative[-1]
    if total_distance <= 0:
        return issues
    rate = total_distance / price
    for stop in _entry_stops(entry):
        farthest = stop.get("farthest_sequence")
        if not farthest:
            continue
        index = int(stop.get("sequence") or 0)
        end = int(farthest)
        if index < 1 or end > len(stops) or end <= index:
            continue
        reach = cumulative[end - 1] - cumulative[index - 1]
        if reach > rate * FARE_REACH_RATIO:
            issues.append(_issue(
                "fare_conflict_reach", "error",
                f"第 {index} 站“{stop.get('name')}”1 元可到“{stop.get('farthest_stop')}”，"
                f"约 {reach / 1000:.1f} 公里，是按票价推算的每元里程"
                f"（{rate / 1000:.1f} 公里）的 {reach / rate:.1f} 倍，与票价字段矛盾",
                route_key=entry.get("route_key"), line=entry.get("source_line_name"),
                direction=entry.get("direction"),
                details={
                    "sequence": index,
                    "stop": stop.get("name"),
                    "farthest_stop": stop.get("farthest_stop"),
                    "reach_meters": round(reach),
                    "meters_per_yuan": round(rate),
                    "ratio": round(reach / rate, 2),
                    "total_price": total_price,
                },
            ))
    return issues


def check_symmetry_range(forward: dict[str, Any], backward: dict[str, Any],
                         forward_route: dict[str, Any], backward_route: dict[str, Any],
                         ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """反向区间对称性（可选检查，默认不启用）。

    同一线路的两个方向通常并不走完全相同的物理路：绕行、单向运行、招呼站
    位置差异都会让两边对不上，所以不对称在实际运营中是常态，不作为标注错误。
    需要排查某条线路时再打开。
    """
    issues: list[dict[str, Any]] = []
    notes: list[dict[str, Any]] = []

    forward_stops = forward_route.get("stops") or []
    backward_stops = backward_route.get("stops") or []
    forward_names = [str(stop.get("name") or "") for stop in forward_stops]
    if not forward_names:
        return issues, notes

    # 两个方向的站序对照：按站名把同一个物理站对上号
    forward_positions: dict[str, list[int]] = defaultdict(list)
    for index, name in enumerate(forward_names, 1):
        forward_positions[name].append(index)
    backward_of_forward: dict[int, int] = {}
    forward_of_backward: dict[int, int] = {}
    for index, stop in enumerate(backward_stops, 1):
        candidates = forward_positions.get(str(stop.get("name") or ""))
        if not candidates:
            continue
        backward_of_forward.setdefault(candidates[0], index)
        forward_of_backward.setdefault(index, candidates[0])

    shared = len(forward_of_backward)
    if shared < max(3, SYMMETRY_MIN_MATCH_RATIO * len(forward_names)):
        notes.append(_issue(
            "symmetry_unverifiable", "info",
            f"两个方向的同名站只对上 {shared}/{len(forward_names)} 个，无法比对反向区间",
            line=forward.get("source_line_name"),
            details={"forward_direction": forward.get("direction"),
                     "backward_direction": backward.get("direction"),
                     "matched_stops": shared, "forward_stops": len(forward_names)},
        ))
        return issues, notes

    # 正向：从第 a 站 1 元最远能到的正向站序
    forward_end: dict[int, int] = {}
    for stop in _entry_stops(forward):
        sequence = int(stop.get("sequence") or 0)
        farthest = stop.get("farthest_sequence")
        forward_end[sequence] = int(farthest) if farthest else sequence

    # 反向：从第 j 站 1 元最远能到的反向站序
    backward_end: dict[int, int] = {}
    for stop in _entry_stops(backward):
        sequence = int(stop.get("sequence") or 0)
        farthest = stop.get("farthest_sequence")
        backward_end[sequence] = int(farthest) if farthest else sequence

    # 逐段比对：同一段路，正向说“1 元到得了”，反向也必须说“到得了”，反之亦然。
    for origin in sorted(forward_end):
        end = forward_end[origin]
        origin_backward = backward_of_forward.get(origin)
        if origin_backward is None:
            continue
        for target in range(origin + 1, len(forward_names) + 1):
            target_backward = backward_of_forward.get(target)
            if target_backward is None:
                continue
            forward_reaches = target <= end
            # 反向站序里，原站比目标站更靠后，所以反向说“回得到”指的是
            # 原站的反向站序不超过反向窗口的末端。
            backward_reaches = origin_backward <= backward_end.get(target_backward, target_backward)
            if forward_reaches == backward_reaches:
                continue
            target_name = forward_names[target - 1]
            if forward_reaches:
                message = (f"正向从第 {origin} 站“{forward_names[origin - 1]}”1 元能到"
                           f"“{target_name}”，但反向从“{target_name}”1 元回不到这一站")
            else:
                message = (f"正向从第 {origin} 站“{forward_names[origin - 1]}”1 元到不了"
                           f"“{target_name}”，但反向从“{target_name}”1 元却能回到这一站")
            issues.append(_issue(
                "symmetry_mismatch", "warning",
                message + "，两个方向的区间不对称",
                line=forward.get("source_line_name"),
                direction=forward.get("direction"),
                details={
                    "forward_direction": forward.get("direction"),
                    "backward_direction": backward.get("direction"),
                    "origin_sequence": origin,
                    "origin_stop": forward_names[origin - 1],
                    "target_sequence": target,
                    "target_stop": target_name,
                    "forward_reaches": forward_reaches,
                    "backward_reaches": backward_reaches,
                },
            ))
    return issues, notes


def check_farthest_range(entry: dict[str, Any]) -> list[dict[str, Any]]:
    """标注口径本身：1 元最远到站必须晚于本站。

    前端三处（app.js 的 reachableInterval、transit-planner 的 buildFareModel、
    yuan-reach 的可达计算）对 farthest_sequence ≤ 本站序的标注一致地当作
    “无区间”处理；“只能坐到下一站”是合法标注，不在此列。这里只拦真正
    无效的标注，避免它们被静默丢弃。
    """
    issues: list[dict[str, Any]] = []
    for stop in _entry_stops(entry):
        farthest = stop.get("farthest_sequence")
        if not farthest:
            continue
        sequence = int(stop.get("sequence") or 0)
        end = int(farthest)
        if sequence >= 1 and end <= sequence:
            issues.append(_issue(
                "farthest_not_after_origin", "error",
                f"第 {sequence} 站“{stop.get('name')}”的最远到站序 {end} 不晚于本站，"
                f"等价于无区间；请改为下一站（第 {sequence + 1} 站）或清空该站标注",
                route_key=entry.get("route_key"), line=entry.get("source_line_name"),
                direction=entry.get("direction"),
                details={"sequence": sequence, "stop": stop.get("name"),
                         "farthest_sequence": end},
            ))
    return issues


def check_blank_stops(entry: dict[str, Any]) -> list[dict[str, Any]]:
    """哪些站还没标注 1 元最远到站。

    末站天然没有“再往前”的区间，不算漏标；其余空着的站都需要人工补录。
    """
    stops = _entry_stops(entry)
    blank = [str(stop.get("name") or "")
             for stop in stops[:-1] if not stop.get("farthest_sequence")]
    if not blank:
        return []
    return [_issue(
        "blank_stop", "info",
        f"{len(blank)} 个站还没有标注 1 元最远到站",
        route_key=entry.get("route_key"), line=entry.get("source_line_name"),
        direction=entry.get("direction"),
        details={"blank_stops": blank, "blank_count": len(blank)},
    )]


def lint(routes: list[dict[str, Any]], annotations: Any,
         *, review_items: list[dict[str, Any]] | None = None,
         check_symmetry: bool = False,
         check_monotonic: bool = False) -> dict[str, Any]:
    """执行全部校验，返回结构化结果。

    check_symmetry / check_monotonic 默认关闭：反向不对称与区间不单调在实际
    运营中很常见，视为正常现象而不是标注错误。需要排查时再打开。
    """
    route_index: dict[str, dict[str, Any]] = {}
    for route in routes:
        if isinstance(route, dict):
            route_index[route_key(route)] = route

    if isinstance(annotations, dict):
        entries = list(annotations.get("directions") or [])
    else:
        entries = list(annotations or [])

    issues: list[dict[str, Any]] = []

    # 1. 标注与当前线路是否对得上、票价字段矛盾、空标注。
    for entry in entries:
        key = entry.get("route_key")
        route = route_index.get(key)
        if route is None:
            issues.append(_issue(
                "unknown_route", "error",
                "标注指向的线路方向在当前线路数据中不存在（可能已改线或下线）",
                route_key=key, line=entry.get("source_line_name"),
                direction=entry.get("direction"),
            ))
            continue
        issues.extend(check_stale(entry, route))
        issues.extend(check_fare_conflicts(entry, route))
        issues.extend(check_farthest_range(entry))
        issues.extend(check_blank_stops(entry))
        if check_monotonic:
            issues.extend(check_monotonic_range(entry))

    # 2. 反向区间对称性：同一线路的两个方向互相印证（可选，默认关闭）。
    if check_symmetry:
        by_line: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for entry in entries:
            by_line[str(entry.get("source_line_name") or "")].append(entry)
        for line_name, line_entries in by_line.items():
            if len(line_entries) != 2:
                continue
            first, second = line_entries
            forward_route = route_index.get(first.get("route_key"))
            backward_route = route_index.get(second.get("route_key"))
            if not forward_route or not backward_route:
                continue
            symmetry_issues, symmetry_notes = check_symmetry_range(
                first, second, forward_route, backward_route)
            issues.extend(symmetry_issues)
            issues.extend(symmetry_notes)

    # 3. 1 元起步但完全没有标注的方向。
    annotated_keys = {entry.get("route_key") for entry in entries}
    missing = []
    for key, route in route_index.items():
        if str(route.get("fare_type") or "") != "starts_at_one":
            continue
        if key in annotated_keys:
            continue
        missing.append({
            "route_key": key,
            "line": route.get("source_line_name"),
            "direction": route.get("direction"),
            "stop_count": len(route.get("stops") or []),
        })
    for item in missing:
        issues.append(_issue(
            "missing_direction", "warning",
            f"该 1 元起步方向还没有任何区间标注（共 {item['stop_count']} 站）",
            line=item["line"], direction=item["direction"],
            route_key=item["route_key"], details=item,
        ))

    # 4. 录入文件本身解析失败的问题（build_fare_interval_data 收集的复核项）。
    for item in review_items or []:
        issues.append(_issue(
            "entry_parse_failed", "warning",
            f"录入文件解析失败：{item.get('error')}",
            details=item,
        ))

    severity_counts = {"error": 0, "warning": 0, "info": 0}
    for issue in issues:
        severity = issue.get("severity", "info")
        severity_counts[severity] = severity_counts.get(severity, 0) + 1

    blank_stops = sum(issue.get("details", {}).get("blank_count", 0)
                      for issue in issues if issue.get("code") == "blank_stop")
    return {
        "version": 1,
        "generated_at": timestamp(),
        "summary": {
            "annotated_directions": len(entries),
            "total_directions": len(route_index),
            "issues": len(issues),
            "errors": severity_counts.get("error", 0),
            "warnings": severity_counts.get("warning", 0),
            "infos": severity_counts.get("info", 0),
            "unannotated_stops": blank_stops,
            "unannotated_directions": len(missing),
            "by_code": _count_by_code(issues),
            # 反向对称性、单调性属于“正常现象”，默认不查，这里记录实际开关状态。
            "optional_checks": {
                "symmetry": bool(check_symmetry),
                "monotonic": bool(check_monotonic),
            },
        },
        "issues": issues,
    }


def _count_by_code(issues: list[dict[str, Any]]) -> dict[str, int]:
    counts: dict[str, int] = defaultdict(int)
    for issue in issues:
        counts[str(issue.get("code"))] += 1
    return dict(sorted(counts.items()))
