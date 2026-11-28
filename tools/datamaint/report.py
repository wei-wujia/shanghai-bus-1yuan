"""把结构化结果渲染成可直接阅读、贴进 issue 的 Markdown 报告。"""

from __future__ import annotations

from typing import Any

SEVERITY_LABEL = {"error": "错误", "warning": "警告", "info": "提示"}


def _km(meters: Any) -> str:
    try:
        return f"{float(meters) / 1000:.1f} 公里"
    except (TypeError, ValueError):
        return "未知"


def render_changes(result: dict[str, Any]) -> str:
    """改线变更清单。"""
    summary = result.get("summary") or {}
    before = result.get("before") or {}
    after = result.get("after") or {}
    lines = [
        "# 本次变更清单",
        "",
        f"生成时间：{result.get('generated_at', '')}",
        "",
        f"- 基线快照：{before.get('captured_at') or '（无）'}"
        f"（{before.get('route_count') or 0} 个方向"
        f"{'，来源 ' + str(before.get('source')) if before.get('source') else ''}）",
        f"- 当前数据：{after.get('captured_at') or '（无）'}"
        f"（{after.get('route_count') or 0} 个方向"
        f"{'，来源 ' + str(after.get('source')) if after.get('source') else ''}）",
        "",
        "## 汇总",
        "",
        "| 指标 | 数量 |",
        "| --- | --- |",
        f"| 新增方向 | {summary.get('added', 0)} |",
        f"| 消失方向 | {summary.get('removed', 0)} |",
        f"| 发生变更的方向 | {summary.get('changed', 0)} |",
        f"| 涉及线路 | {summary.get('changed_lines', 0)} |",
        f"| 需要复核 1 元区间标注 | {summary.get('needs_annotation_review', 0)} |",
        "",
    ]
    if not result.get("lines"):
        lines += ["本次没有检测到线路变更。", ""]
        return "\n".join(lines)

    lines += ["## 变更明细", ""]
    for block in result.get("lines") or []:
        lines.append(f"### {block.get('line')}")
        lines.append("")
        for direction in block.get("directions") or []:
            status = {"added": "新增方向", "removed": "方向消失",
                      "changed": "方向变更"}.get(direction.get("status"), direction.get("status"))
            lines.append(f"- **{status}**：{direction.get('direction')}（`{direction.get('route_key')}`）")
            for change in direction.get("changes") or []:
                kind = change.get("kind")
                detail = change.get("detail") or {}
                if kind == "stops":
                    bits = []
                    if detail.get("added"):
                        bits.append(f"新增 {len(detail['added'])} 站（{'、'.join(detail['added'][:6])}）")
                    if detail.get("removed"):
                        bits.append(f"删除 {len(detail['removed'])} 站（{'、'.join(detail['removed'][:6])}）")
                    if detail.get("renamed"):
                        pairs = "、".join(f"{item['from']}→{item['to']}" for item in detail["renamed"][:6])
                        bits.append(f"改名 {len(detail['renamed'])} 处（{pairs}）")
                    if detail.get("moved"):
                        pairs = "、".join(f"{item['name']}（{item['distance']} 米）"
                                          for item in detail["moved"][:6])
                        bits.append(f"位置变动 {len(detail['moved'])} 处（{pairs}）")
                    if not bits:
                        bits.append(f"站数 {detail.get('old_count')} → {detail.get('new_count')}")
                    lines.append(f"  - 站点：{'；'.join(bits)}")
                elif kind == "geometry":
                    lines.append(
                        f"  - 走向：已变化（折线点数 {detail.get('old_points')} → "
                        f"{detail.get('new_points')}，最大偏移约 "
                        f"{_km(detail.get('offset_meters'))}）")
                elif kind == "fare":
                    parts = []
                    for field, change in detail.items():
                        parts.append(f"{field}: {change.get('before')} → {change.get('after')}")
                    lines.append(f"  - 票价：{'；'.join(parts)}")
                elif kind == "endpoints":
                    lines.append(
                        f"  - 起讫点：{detail.get('before', {}).get('start_stop')} → "
                        f"{detail.get('before', {}).get('end_stop')} 变成 "
                        f"{detail.get('after', {}).get('start_stop')} → "
                        f"{detail.get('after', {}).get('end_stop')}")
            if direction.get("needs_annotation_review"):
                lines.append("  - **需要复核 1 元区间标注**"
                             "（可运行 `python tools/data_maintain.py migrate` 自动迁移）")
            lines.append("")
    return "\n".join(lines)


def render_lint(result: dict[str, Any]) -> str:
    """标注一致性校验报告。"""
    summary = result.get("summary") or {}
    optional = summary.get("optional_checks") or {}
    lines = [
        "# 1 元区间标注一致性校验",
        "",
        f"生成时间：{result.get('generated_at', '')}",
        "",
        "## 汇总",
        "",
        "| 指标 | 数量 |",
        "| --- | --- |",
        f"| 已标注方向 | {summary.get('annotated_directions', 0)} |",
        f"| 线路方向总数 | {summary.get('total_directions', 0)} |",
        f"| 未标注方向 | {summary.get('unannotated_directions', 0)} |",
        f"| 未标注站点 | {summary.get('unannotated_stops', 0)} |",
        f"| 错误 | {summary.get('errors', 0)} |",
        f"| 警告 | {summary.get('warnings', 0)} |",
        f"| 提示 | {summary.get('infos', 0)} |",
        "",
    ]

    skipped = []
    if not optional.get("symmetry"):
        skipped.append("反向区间对称性")
    if not optional.get("monotonic"):
        skipped.append("1 元区间单调性")
    if skipped:
        lines += [
            "> 以下检查默认关闭，因为实际运营中属于正常现象，不算标注错误：",
            ">",
        ]
        lines += [f"> - {name}" for name in skipped]
        lines += [
            ">",
            "> 需要排查时可用 `--check-symmetry` / `--check-monotonic` 打开。",
            "",
        ]

    by_code = summary.get("by_code") or {}
    if by_code:
        lines += ["| 问题类型 | 数量 |", "| --- | --- |"]
        for code, count in by_code.items():
            lines.append(f"| {code} | {count} |")
        lines.append("")

    issues = result.get("issues") or []
    if not issues:
        lines += ["没有发现问题，标注与线路数据一致。", ""]
        return "\n".join(lines)

    order = {"error": 0, "warning": 1, "info": 2}
    for severity in ("error", "warning", "info"):
        subset = [issue for issue in issues if issue.get("severity") == severity]
        if not subset:
            continue
        lines.append(f"## {SEVERITY_LABEL.get(severity, severity)}（{len(subset)} 条）")
        lines.append("")
        for issue in sorted(subset, key=lambda item: order.get(item.get("severity"), 9)):
            location = " / ".join(part for part in (issue.get("line"), issue.get("direction")) if part)
            lines.append(f"- **[{issue.get('code')}]** {location}：{issue.get('message')}")
        lines.append("")
    return "\n".join(lines)


def render_migration(result: dict[str, Any]) -> str:
    """区间迁移报告。"""
    summary = result.get("summary") or {}
    lines = [
        "# 1 元区间自动迁移",
        "",
        f"生成时间：{result.get('generated_at', '')}",
        "",
        "## 汇总",
        "",
        "| 指标 | 数量 |",
        "| --- | --- |",
        f"| 录入文件 | {summary.get('entry_files', 0)} |",
        f"| 需要迁移的方向 | {summary.get('migrated_directions', 0)} |",
        f"| 免迁移/无法处理 | {summary.get('skipped', 0)} |",
        f"| 留空待人工补录的站 | {summary.get('pending_stops', 0)} |",
        f"| 最远到站失效需人工确认 | {summary.get('unresolved_farthests', 0)} |",
        "",
    ]
    directions = result.get("directions") or []
    if not directions:
        lines += ["没有需要迁移的方向。", ""]
    for direction in directions:
        lines.append(f"### {direction.get('line')} / {direction.get('direction')}")
        lines.append("")
        lines.append(f"- 源文件：`{direction.get('source_file')}`")
        lines.append(f"- 站数：{direction.get('old_stop_count')} → {direction.get('new_stop_count')}"
                     f"（成功对上的 {direction.get('mapped_count')} 个）")
        for note in direction.get("renamed_notes") or []:
            if note.get("kind") == "matched_by_coordinate":
                lines.append(f"- 按坐标对上：`{note.get('old_stop')}` → `{note.get('new_stop')}`"
                             f"（相距 {note.get('distance')} 米）")
            else:
                lines.append(f"- 按相似站名对上：`{note.get('old_stop')}` → `{note.get('new_stop')}`"
                             f"（相似度 {note.get('similarity')}）")
        if direction.get("pending_stops"):
            lines.append(f"- **留空待人工补录**（{len(direction['pending_stops'])} 站）："
                         + "、".join(direction["pending_stops"]))
        for item in direction.get("unresolved_farthests") or []:
            lines.append(f"- 第 {item.get('sequence')} 站“{item.get('stop')}”：{item.get('reason')}")
        if direction.get("dropped_stops"):
            lines.append("- 已撤销的站（标注一并作废）：" + "、".join(direction["dropped_stops"]))
        lines.append("")

    skipped = result.get("skipped") or []
    if skipped:
        lines.append("## 未处理的文件")
        lines.append("")
        for item in skipped:
            lines.append(f"- `{item.get('source_file')}`：{item.get('reason')}")
        lines.append("")
    return "\n".join(lines)
