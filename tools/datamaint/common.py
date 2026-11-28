"""数据维护工具的公共部件：路径、线路键、几何换算与文件读写。

`tools/datamaint` 里的几个模块（改线监测、标注校验、区间迁移）共用这里的
路径常量与几何计算，保证各处对“同一条线路”“同一个站”的判断口径一致。
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Iterable, Sequence

# tools/ 目录本身不是包，但里面只有纯函数模块，放进 sys.path 后可以直接复用
# build_map_index.py 的折线解析与抽稀实现，避免同一套几何算法写两遍。
TOOLS_DIR = Path(__file__).resolve().parents[1]
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

ROOT = Path(__file__).resolve().parents[2]
DATA_DIR = ROOT / "data"
PROCESSED_DIR = DATA_DIR / "processed"
ROUTES_FILE = PROCESSED_DIR / "eligible_routes.json"
FARE_INTERVALS_FILE = PROCESSED_DIR / "fare_intervals.json"
SNAPSHOT_DIR = DATA_DIR / "snapshots"
BASELINE_SNAPSHOT = SNAPSHOT_DIR / "baseline.json"
ENTRY_DIR = ROOT / "一元起步线路区间录入" / "processed"
MIGRATED_DIR = ROOT / "一元起步线路区间录入" / "migrated"
REPORTS_DIR = ROOT / "reports"

# 上海纬度附近：1 度纬度约 111320 米，1 度经度还要再乘 cos(纬度)。
LONGITUDE_SCALE = math.cos(math.radians(31.2))
METERS_PER_DEGREE = 111320.0

# 站名比对时忽略的字符（空白、括号、标点），用于识别“同一站的不同写法”。
_PUNCTUATION_RE = re.compile(
    r"[\s　()（）\[\]【】\-—_+,，。.、:：;；'\"“”‘’/\\|!！?？~`·]+")


def route_key(route: dict[str, Any]) -> str:
    """线路方向唯一键：线路名 + 高德方向 ID。"""
    return f"{route.get('source_line_name', '')}|{route.get('amap_line_id', '')}"


def relative(path: Path) -> str:
    try:
        return str(Path(path).resolve().relative_to(ROOT)).replace("\\", "/")
    except ValueError:
        return str(path)


def load_json(path: Path, default: Any = None) -> Any:
    try:
        with Path(path).open(encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, json.JSONDecodeError):
        return default


def write_json(path: Path, value: Any) -> None:
    """原子写 JSON：先写临时文件再替换，避免中途失败留下半个文件。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp_name, path)
    except BaseException:
        try:
            os.unlink(temp_name)
        except FileNotFoundError:
            pass
        raise


def write_text(path: Path, text: str) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)


def distance_meters(lng1: float | None, lat1: float | None,
                    lng2: float | None, lat2: float | None) -> float:
    """两点间近似距离（米）。缺少坐标时返回无穷大，调用方据此跳过。"""
    if None in (lng1, lat1, lng2, lat2):
        return math.inf
    dx = (float(lng2) - float(lng1)) * LONGITUDE_SCALE
    dy = float(lat2) - float(lat1)
    return math.hypot(dx, dy) * METERS_PER_DEGREE


def stop_distance(stop_a: dict[str, Any], stop_b: dict[str, Any]) -> float:
    return distance_meters(stop_a.get("longitude"), stop_a.get("latitude"),
                           stop_b.get("longitude"), stop_b.get("latitude"))


def cumulative_distances(stops: Sequence[dict[str, Any]]) -> list[float]:
    """按站点顺序累加里程，返回长度与 stops 相同的数组（单位：米）。"""
    cumulative = [0.0]
    for index in range(1, len(stops)):
        cumulative.append(cumulative[-1] + stop_distance(stops[index - 1], stops[index]))
    return cumulative


def normalize_stop_name(name: Any) -> str:
    """站名归一化：去掉空白与标点，用于“同一站的不同写法”比对。"""
    return _PUNCTUATION_RE.sub("", str(name or "")).strip().lower()


def parse_polyline(text: str | None) -> list[tuple[float, float]]:
    """把 "lng,lat;lng,lat" 解析成 [(lng, lat)]，无效点直接丢弃。"""
    if not isinstance(text, str) or not text.strip():
        return []
    points: list[tuple[float, float]] = []
    for chunk in text.split(";"):
        parts = chunk.split(",")
        if len(parts) != 2:
            continue
        try:
            longitude = float(parts[0])
            latitude = float(parts[1])
        except ValueError:
            continue
        if math.isfinite(longitude) and math.isfinite(latitude):
            points.append((longitude, latitude))
    return points


def polyline_digest(text: str | None) -> str:
    """折线指纹。走向变了指纹就会变，用来快速判断“走向是否改过”。"""
    if not isinstance(text, str):
        text = ""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def simplify_points(points: list[tuple[float, float]], tolerance: float) -> list[tuple[float, float]]:
    """折线抽稀（Douglas-Peucker），与地图概览几何使用同一套实现。"""
    import build_map_index  # 延迟导入，避免模块级路径解析带来副作用

    return build_map_index.simplify(points, tolerance)


def downsample(points: list[tuple[float, float]], limit: int) -> list[tuple[float, float]]:
    """等间隔抽样，保留首尾点，用于给快照留一份轻量走向。"""
    if limit <= 0 or len(points) <= limit:
        return list(points)
    step = (len(points) - 1) / (limit - 1)
    sampled = [points[round(index * step)] for index in range(limit)]
    sampled[0] = points[0]
    sampled[-1] = points[-1]
    return sampled


def timestamp() -> str:
    """本地时区时间戳，用于报告与快照。"""
    return time.strftime("%Y-%m-%dT%H:%M:%S%z")


def slug_timestamp() -> str:
    """文件名用的时间戳（不含时区符号，方便排序）。"""
    return time.strftime("%Y%m%d-%H%M%S")


def first(iterable: Iterable[Any], default: Any = None) -> Any:
    for item in iterable:
        return item
    return default
