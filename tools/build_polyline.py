"""为自制线路拼接「沿道路」的折线（polyline）。

背景：高德没有这条线路的走向数据时，需要自己造一份 raw 响应。站点坐标可以从
已有线路复用或自己拾取，但站点之间若只做直线连线，在地图上路网会明显失真。
本工具把相邻两站之间的路段拼成一条贴路的折线：

  1. 先从项目已有的 1000+ 条方向折线里找「同时经过这两个站」的路段直接借用
     —— 这是最贴合公交实际走向的来源，且不消耗 API 额度；
  2. 借不到时调用高德路径规划（步行 / 驾车）取该段折线；
  3. 把各段首尾去重拼接成 "lng,lat;lng,lat;..." 输出。

坐标统一 GCJ-02，与项目其余数据一致，不做坐标系转换。

用法：
    # 第一步：站名批量查坐标（新线路站点不在项目数据里时）
    python tools/build_polyline.py 站名清单.txt --geocode --out tmp/站点候选.json
    # 人工核对候选文件，把每站选定坐标填进 "chosen" 字段，再：
    python tools/build_polyline.py 站名清单.txt --stops tmp/站点候选.json --out tmp/折线.txt

    # 站点已经在项目数据里时，直接：
    python tools/build_polyline.py 站名清单.txt
    python tools/build_polyline.py 站名清单.txt --mode driving --out tmp/新线路_polyline.txt

站名清单：每行一个站名，按方向顺序排列，# 开头为注释。

--geocode 输出格式：每个站名带 candidates（高德 POI 严格匹配结果）与 chosen
（默认取最佳候选，可人工改成任意候选的 location）。查不到或匹配不上的 station
会标记 needs_review=true，务必人工处理后再传给 --stops。

注意：公交走向可能与驾车/步行规划不同（单行道、绕行、专用道），生成后应在地图上核对。
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import build_map_index  # noqa: E402  (本文件在 tools/ 里，可直接导入同目录模块)
from utils.amap_api import atomic_write_json, parse_location  # noqa: E402
from utils.request_amap import AmapRequestError, QuotaExceededError, request_amap_json  # noqa: E402

parse_polyline = build_map_index.parse_polyline

ROUTES_FILE = ROOT / "data" / "processed" / "eligible_routes.json"
LONGITUDE_SCALE = math.cos(math.radians(31.2))
METERS_PER_DEGREE = 111320.0
BORROW_MAX_METERS = 60          # 站点投影到已有折线的最大容许误差
REQUEST_DELAY = 0.35            # 高德路径规划调用间隔（秒）
MAX_RETRY = 3


def distance_meters(a: tuple[float, float], b: tuple[float, float]) -> float:
    dx = (b[0] - a[0]) * LONGITUDE_SCALE
    dy = b[1] - a[1]
    return math.hypot(dx, dy) * METERS_PER_DEGREE


def index_existing_stops(routes: list[dict[str, Any]]) -> dict[str, tuple[float, float]]:
    """站名 → 坐标（首次出现优先），供清单查坐标。"""
    result: dict[str, tuple[float, float]] = {}
    for route in routes:
        for stop in route.get("stops") or []:
            name = str(stop.get("name") or "").strip()
            longitude, latitude = stop.get("longitude"), stop.get("latitude")
            if not name or not isinstance(longitude, (int, float)) or not isinstance(latitude, (int, float)):
                continue
            if name not in result:
                result[name] = (float(longitude), float(latitude))
    return result


def nearest_index(point: tuple[float, float], points: list[tuple[float, float]]) -> tuple[float, int]:
    best_distance, best_index = math.inf, -1
    for index, candidate in enumerate(points):
        distance = distance_meters(point, candidate)
        if distance < best_distance:
            best_distance, best_index = distance, index
    return best_distance, best_index


def borrow_segment(
    origin: tuple[float, float], destination: tuple[float, float],
    polylines: list[list[tuple[float, float]]]
) -> list[tuple[float, float]] | None:
    """从已有折线中借一段同时贴近两站的路段；返回 None 表示借不到。"""
    best: tuple[float, list[tuple[float, float]]] | None = None
    for points in polylines:
        if len(points) < 3:
            continue
        start_error, start_index = nearest_index(origin, points)
        end_error, end_index = nearest_index(destination, points)
        if start_error > BORROW_MAX_METERS or end_error > BORROW_MAX_METERS:
            continue
        if abs(start_index - end_index) < 2:
            continue
        first, last = sorted((start_index, end_index))
        segment = points[first:last + 1]
        # 统一方向：保证从 origin 一侧走向 destination 一侧。
        if distance_meters(segment[0], origin) > distance_meters(segment[-1], origin):
            segment = list(reversed(segment))
        score = start_error + end_error
        if best is None or score < best[0]:
            best = (score, segment)
    return best[1] if best else None


def normalize_stop_name(name: Any) -> str:
    """站名比对用：去空白与括号备注，统一全半角括号。"""
    text = str(name or "").strip().replace("（", "(").replace("）", ")")
    return "".join(char for char in text if not char.isspace())


def geocode_stops(names: list[str]) -> dict[str, Any]:
    """批量查站名对应的高德 POI，严格名称优先，输出可人工确认的候选文件。"""
    key = os.getenv("AMAP_KEY", "").strip()
    if not key:
        raise SystemExit("查询站点坐标需要 AMAP_KEY 环境变量")

    result: dict[str, Any] = {
        "version": 1,
        "note": "人工核对每个站的 chosen；查不到或需确认的站标 needs_review=true，改完再传给 --stops",
        "stops": [],
    }
    for name in names:
        payload: dict[str, Any] = {"name": name, "candidates": [], "chosen": None, "needs_review": False}
        try:
            response = request_amap_json("https://restapi.amap.com/v3/place/text", params={
                "key": key, "keywords": name, "city": "上海", "types": "150700", "offset": 10
            }, timeout=15)
            pois = response.get("pois") or []
        except QuotaExceededError as error:
            # 额度用尽：保留已完成的部分结果并停止，不让本轮白跑。
            payload["error"] = f"当日额度已用尽，查询中止：{error}"
            result["stops"].append(payload)
            result["quota_exceeded"] = True
            break
        except AmapRequestError as error:
            pois = []
            payload["error"] = str(error)

        normalized = normalize_stop_name(name)
        exact, fuzzy = [], []
        for poi in pois:
            location = parse_location(str(poi.get("location", "")))
            if location is None:
                continue
            candidate = {
                "name": poi.get("name", ""),
                "location": f"{location[0]:.6f},{location[1]:.6f}",
                "address": poi.get("address", ""),
            }
            label = normalize_stop_name(poi.get("name", ""))
            # 严格匹配：POI 名称去「(公交站)」后与站名一致，或以站名开头加括号备注。
            base = label.split("(")[0]
            (exact if base == normalized else fuzzy).append(candidate)

        ordered = exact + fuzzy
        payload["candidates"] = ordered[:8]
        if exact:
            payload["chosen"] = exact[0]["location"]
        elif ordered:
            payload["chosen"] = ordered[0]["location"]
            payload["needs_review"] = True
        else:
            payload["needs_review"] = True
        result["stops"].append(payload)
        time.sleep(REQUEST_DELAY)
    return result


def request_amap_segment(
    origin: tuple[float, float], destination: tuple[float, float], mode: str, key: str
) -> list[tuple[float, float]]:
    """请求一段路径规划折线；额度用尽直接上抛，其余失败返回空列表。"""
    endpoint = "walking" if mode == "walking" else "driving"
    url = f"https://restapi.amap.com/v3/direction/{endpoint}"
    params = {
        "key": key,
        "origin": f"{origin[0]:.6f},{origin[1]:.6f}",
        "destination": f"{destination[0]:.6f},{destination[1]:.6f}",
    }
    try:
        # 旧行为是 status!=1 也重试 3 次，用 retry_on_failed 保留该口径；
        # 额度类失败在 request_amap_json 里直接抛出，不再空耗重试。
        response = request_amap_json(url, params, timeout=20, max_attempts=MAX_RETRY,
                                     retry_wait_base=2.0, retry_on_failed=True)
    except AmapRequestError as error:
        print(f"  ! {endpoint} 请求失败：{error}", file=sys.stderr)
        return []
    if response.get("status") != "1":
        print(f"  ! {endpoint} 请求失败：{response.get('info', '')}", file=sys.stderr)
        return []
    paths = (response.get("route") or {}).get("paths") or []
    if not paths:
        return []
    points: list[tuple[float, float]] = []
    for step in paths[0].get("steps", []):
        parsed = parse_polyline(step.get("polyline"))
        if not points:
            points.extend(parsed)
        elif parsed:
            points.extend(parsed[1:])  # 相邻 step 首尾重合，去重点
    return points


def join_segments(segments: list[list[tuple[float, float]]]) -> list[tuple[float, float]]:
    result: list[tuple[float, float]] = []
    for segment in segments:
        if not segment:
            continue
        if not result:
            result.extend(segment)
            continue
        # 上一段终点与本段起点接近时，去掉本段首点，避免折线回头。
        if distance_meters(result[-1], segment[0]) <= 12:
            result.extend(segment[1:])
        else:
            result.extend(segment)
    return result


def format_polyline(points: list[tuple[float, float]]) -> str:
    return ";".join(f"{longitude:.6f},{latitude:.6f}" for longitude, latitude in points)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="为自制线路拼接沿道路的折线")
    parser.add_argument("stops_file", type=Path, help="站名清单 TXT，每行一站，# 开头为注释")
    parser.add_argument("--stops", type=Path, help='补充坐标 JSON：{"站名": "lng,lat"} 或 --geocode 产出的候选文件')
    parser.add_argument("--geocode", action="store_true", help="用高德 POI 搜索批量查站名坐标，输出候选文件供人工确认")
    parser.add_argument("--mode", choices=("walking", "driving"), default="driving",
                        help="借用失败时使用的路径规划方式（默认 driving，更贴近公交）")
    parser.add_argument("--out", type=Path, help="输出 polyline 文本的文件路径")
    parser.add_argument("--no-borrow", action="store_true", help="跳过借用，全部走高德路径规划")
    args = parser.parse_args(argv)

    names = [line.strip() for line in args.stops_file.read_text(encoding="utf-8-sig").splitlines()
             if line.strip() and not line.lstrip().startswith("#")]
    if len(names) < 2:
        print("站名清单至少需要两站", file=sys.stderr)
        return 1

    routes = json.loads(ROUTES_FILE.read_text(encoding="utf-8"))
    known = index_existing_stops(routes)
    if args.stops:
        supplied = json.loads(args.stops.read_text(encoding="utf-8"))
        known.update({name: parse_location(value) for name, value in supplied.items()
                      if parse_location(value) is not None})

    if args.geocode:
        payload = geocode_stops(names)
        target = args.out or ROOT / "tmp" / "站点候选.json"
        target.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_json(target, payload)
        print(f"已写入 {target}")
        if payload.get("quota_exceeded"):
            print("! 当日额度已用尽，部分站名未查询；候选文件里已标注，明天可重跑补齐", file=sys.stderr)
        for item in payload["stops"]:
            chosen = item.get("chosen")
            status = "待核对" if item.get("needs_review") else (chosen or "无候选")
            print(f"  {item['name']}: {status}")
        return 0

    # --stops 既接受 {"站名": "lng,lat"}，也接受 --geocode 产出的候选文件。
    if args.stops:
        raw = json.loads(args.stops.read_text(encoding="utf-8"))
        if isinstance(raw, dict) and "stops" in raw:
            known.update({item["name"]: parse_location(item.get("chosen"))
                          for item in raw["stops"] if parse_location(item.get("chosen")) is not None})

    missing = [name for name in names if name not in known or known[name] is None]
    if missing:
        print(f"以下站名缺少坐标，请用 --stops 或 --geocode 补充：{', '.join(missing)}", file=sys.stderr)
        return 1
    coordinates = [known[name] for name in names]

    polylines = [] if args.no_borrow else [
        points for points in (parse_polyline(route.get("polyline")) for route in routes) if len(points) > 1
    ]
    key = os.getenv("AMAP_KEY", "").strip()
    if not args.no_borrow and not key:
        print("提示：未设置 AMAP_KEY，借用失败的路段将以直线连接", file=sys.stderr)

    segments: list[list[tuple[float, float]]] = []
    sources: list[str] = []
    failed_segments: list[dict[str, Any]] = []
    quota_aborted = False
    for index in range(len(coordinates) - 1):
        origin, destination = coordinates[index], coordinates[index + 1]
        label = f"{names[index]} → {names[index + 1]}"
        segment = None if args.no_borrow else borrow_segment(origin, destination, polylines)
        if segment:
            sources.append(f"{label}: 借用已有线路折线")
        elif key:
            if index:
                time.sleep(REQUEST_DELAY)
            try:
                segment = request_amap_segment(origin, destination, args.mode, key)
            except QuotaExceededError as error:
                print(f"\n! 高德当日额度已用尽（{error}），停止路径规划；"
                      f"已请求过的路段保留，缺口按直线连接记录在待复核清单。", file=sys.stderr)
                quota_aborted = True
            if segment:
                sources.append(f"{label}: 高德{args.mode}规划")
            else:
                reason = "额度用尽，未请求" if quota_aborted else "API 失败"
                sources.append(f"{label}: {reason}，直线连接")
                failed_segments.append({
                    "from": names[index], "to": names[index + 1],
                    "origin": list(origin), "destination": list(destination),
                    "error": reason,
                })
            if quota_aborted:
                break
        else:
            sources.append(f"{label}: 直线连接（未设置 AMAP_KEY）")
            failed_segments.append({
                "from": names[index], "to": names[index + 1],
                "origin": list(origin), "destination": list(destination),
                "error": "未设置 AMAP_KEY",
            })
        if not segment:
            segment = [origin, destination]
        segments.append(segment)

    result = join_segments(segments)
    polyline = format_polyline(result)
    print("\n".join(sources))
    print(f"\n共 {len(result)} 个折线点，{len(polyline)} 字符")
    if args.out:
        args.out.write_text(polyline + "\n", encoding="utf-8", newline="\n")
        print(f"已写入 {args.out}")
    else:
        print(polyline)
    if failed_segments:
        # 直线连接不代表真实走向：把缺口写成待复核清单，避免静默降级被当成成品。
        review = {
            "version": 1,
            "mode": args.mode,
            "note": "这些路段没能拿到沿道路折线（额度用尽或请求失败），输出里是直线连接，需人工复核或重跑。",
            "segments": failed_segments,
        }
        review_path = (args.out.with_name(args.out.name + ".needs_review.json")
                       if args.out else ROOT / "tmp" / "折线.needs_review.json")
        atomic_write_json(review_path, review)
        print(f"! {len(failed_segments)} 段为直线连接，待复核清单已写入 {review_path}", file=sys.stderr)
    return 2 if quota_aborted else 0


if __name__ == "__main__":
    raise SystemExit(main())
