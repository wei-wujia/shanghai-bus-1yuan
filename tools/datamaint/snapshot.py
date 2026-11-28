"""基线快照：把某一时刻的线路数据压缩成可长期保存、可比对的形态。

为什么不是直接复制 `eligible_routes.json`（约 9.6MB）？快照要频繁生成、长期保存，
体积必须小。快照只保留做“改线监测”和“区间迁移”真正需要的信息：

    * 线路方向的身份与票价字段（用于判断票价是否改动）
    * 每个站点的站名、高德站点 ID 与坐标（用于按站名/坐标做区间迁移）
    * 折线指纹与点数（用于判断走向是否改动）
    * 一份抽稀后的走向轮廓（用于估算走向偏移量级，几十个点即可）

生成快照 = 记录“当时的样子”；下一次抓取后再生成一份，两份一比就是变更清单。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .common import (
    ROUTES_FILE,
    load_json,
    parse_polyline,
    polyline_digest,
    route_key,
    simplify_points,
    downsample,
    timestamp,
    write_json,
)

SNAPSHOT_FORMAT = "shanghai-bus-route-snapshot@1"

# 快照里的走向轮廓：先按 80 米容差抽稀，再等间隔保留 32 个点。
# 这个精度足够回答“走向大概偏了多少米”，又不会让快照膨胀。
SHAPE_TOLERANCE_METERS = 80.0
SHAPE_MAX_POINTS = 32


def capture(routes: list[dict[str, Any]], *, captured_at: str | None = None,
            source: str | None = None) -> dict[str, Any]:
    """把线路数据压缩成快照结构。"""
    records: dict[str, Any] = {}
    for route in routes:
        if not isinstance(route, dict):
            continue
        key = route_key(route)
        stops = []
        for stop in route.get("stops") or []:
            if not isinstance(stop, dict):
                continue
            stops.append({
                "n": str(stop.get("name") or ""),
                "i": str(stop.get("amap_stop_id") or ""),
                "x": stop.get("longitude"),
                "y": stop.get("latitude"),
            })
        points = parse_polyline(route.get("polyline"))
        shape = downsample(simplify_points(points, SHAPE_TOLERANCE_METERS), SHAPE_MAX_POINTS)
        records[key] = {
            "line": str(route.get("source_line_name") or ""),
            "id": str(route.get("amap_line_id") or ""),
            "direction": str(route.get("direction") or ""),
            "start_stop": str(route.get("start_stop") or ""),
            "end_stop": str(route.get("end_stop") or ""),
            "basic_price": route.get("basic_price"),
            "total_price": route.get("total_price"),
            "fare_type": str(route.get("fare_type") or ""),
            "price_note": str(route.get("price_note") or ""),
            "stops": stops,
            "polyline_sha": polyline_digest(route.get("polyline")),
            "polyline_points": len(points),
            "shape": [[round(lng, 5), round(lat, 5)] for lng, lat in shape],
        }
    return {
        "format": SNAPSHOT_FORMAT,
        "captured_at": captured_at or timestamp(),
        "source": source,
        "route_count": len(records),
        "routes": records,
    }


def capture_file(path: Path = ROUTES_FILE) -> dict[str, Any]:
    """读取线路数据文件并生成快照。"""
    payload = load_json(path)
    if not isinstance(payload, list):
        raise SystemExit(f"未找到线路数据或格式不正确：{path}")
    return capture(payload, source=str(path))


def write_snapshot(snapshot: dict[str, Any], path: Path) -> Path:
    write_json(Path(path), snapshot)
    return Path(path)


def read_snapshot(path: Path) -> dict[str, Any] | None:
    """读取快照；文件缺失或不是合法快照时返回 None。"""
    payload = load_json(Path(path))
    if not isinstance(payload, dict) or payload.get("format") != SNAPSHOT_FORMAT:
        return None
    if not isinstance(payload.get("routes"), dict):
        return None
    return payload


def describe(snapshot: dict[str, Any] | None) -> dict[str, Any]:
    """快照的元信息，用于在报告里标注“基线是哪一版”。"""
    if not snapshot:
        return {}
    return {
        "captured_at": snapshot.get("captured_at"),
        "source": snapshot.get("source"),
        "route_count": snapshot.get("route_count"),
    }
