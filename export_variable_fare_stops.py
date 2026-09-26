"""把一元起步线路按方向导出为可人工填写最远到站区间的 TXT。"""

from __future__ import annotations

import json
import re
from pathlib import Path


ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / "data" / "processed" / "eligible_routes.json"
OUTPUT_DIR = ROOT / "一元起步线路区间录入"


def safe_filename(value: str) -> str:
    replacements = {"<": "＜", ">": "＞", ":": "：", '"': "＂",
                    "/": "／", "\\": "＼", "|": "｜", "?": "？", "*": "＊"}
    return "".join(replacements.get(char, char) for char in value).rstrip(" .")


def direction_label(route: dict) -> str:
    end_stop = str(route.get("end_stop", "")).strip()
    if end_stop:
        return end_stop
    direction = str(route.get("direction", "")).strip()
    parts = re.split(r"--|—|→", direction)
    return parts[-1].strip() if parts else "未知方向"


def main() -> None:
    routes = json.loads(SOURCE.read_text(encoding="utf-8"))
    routes = [route for route in routes if route.get("fare_type") == "starts_at_one"]
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

    used_names: set[str] = set()
    created = 0
    preserved = 0
    for route in routes:
        line_name = str(route.get("source_line_name", "")).strip()
        destination = direction_label(route)
        stem = safe_filename(f"{line_name} 方向：{destination}")
        filename = f"{stem}.txt"
        if filename.casefold() in used_names:
            route_id = safe_filename(str(route.get("amap_line_id", "方向")))
            filename = f"{stem}（{route_id}）.txt"
        used_names.add(filename.casefold())

        heading = f"{line_name} 方向：{destination} 各站及此站1元最远到站区间"
        stop_lines = [f"{index}.{stop.get('name', '').strip()} "
                      for index, stop in enumerate(route.get("stops", []), 1)]
        content = "\n".join([heading, *stop_lines]) + "\n"
        output_path = OUTPUT_DIR / filename
        if output_path.exists():
            # 人工录入内容优先，后续刷新数据时绝不覆盖已有文件。
            preserved += 1
            continue
        output_path.write_text(content, encoding="utf-8-sig", newline="\n")
        created += 1

    print(f"共 {len(routes)} 个一元起步方向；新增 {created} 个，保留已有 {preserved} 个：{OUTPUT_DIR}")


if __name__ == "__main__":
    main()
