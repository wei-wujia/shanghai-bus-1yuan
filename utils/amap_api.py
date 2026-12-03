"""高德公交线路响应的匹配、校验和整理工具。"""
from __future__ import annotations

import json
import os
import re
import tempfile
from collections import defaultdict
from pathlib import Path
from typing import Any, Iterable

SHANGHAI_CITYCODE = "021"

# 8684 清单名与高德线路标签不一致时，按人工核实后的完整标签严格匹配。
MATCH_LABEL_OVERRIDES = {
    "松江2路内环": {"松江2路内环(乐都路方向)"},
    "松江2路外环": {"松江2路外环(松汇路方向)"},
    "松江3路内圈(谷阳路方向)": {"松江3路内圈(谷阳路方向)"},
    "松江3路外圈(大学城方向)": {"松江3路外圈(大学城方向)"},
    "松江24路(广富林路方向)": {"松江24路(广富林路方向)"},
    "松江24路(谷阳北路方向)": {"松江24路(谷阳北路方向)"},
    "松江42路内圈(沪松公路方向)": {"松江42路内圈(沪松公路方向)"},
    "松江42路外圈(涞寅路方向)": {"松江42路外圈(涞寅路方向)"},
    "松江66路内圈(茸北方向)": {
        "松江66路外圈(茸北方向)", "松江66路内圈(万达方向)"},
    "松江DZ13路": {"松江DZ13线"},
    "松江DZ14路": {"松江DZ14线"},
    "自贸区公交2号线": {"保税区公交2号线"},
    "保税区4号线/自贸区4号线": {"保税区4号线/自贸区4号线"},
    "洋泾便民巴士": {"洋泾便民巴士"},
}

MATCH_ENDPOINT_OVERRIDES = {
    "乐朱线": {frozenset({"朱泾汽车站", "乐高乐园公交枢纽"})},
    "嘉定区江桥医院免费健康直通车": {frozenset({"嘉定区江桥医院", "丰庄路清峪路"})},
    "洋泾便民巴士": {frozenset({"羽山路民生路"}), frozenset({"羽山路民生路站"})},
}

WINDOWS_FILENAME_TRANSLATION = str.maketrans({
    '<': '＜', '>': '＞', ':': '：', '"': '＂', '/': '／',
    '\\': '＼', '|': '｜', '?': '？', '*': '＊',
})


def atomic_write_json(path: Path, value: Any) -> None:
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


def safe_line_filename(line_name: str) -> str:
    """保留可读线路名，同时替换 Windows 不允许出现在文件名中的字符。"""
    return line_name.translate(WINDOWS_FILENAME_TRANSLATION).rstrip(". ")


def route_label(value: str) -> str:
    return re.split(r"[（(]", value.strip(), maxsplit=1)[0].strip()


def response_route_label(route: dict[str, Any]) -> str:
    """从高德方向名中仅移除末尾的“起点--终点”，保留线路自身括号备注。"""
    name = str(route.get("name", "")).strip()
    start = str(route.get("start_stop", ""))
    end = str(route.get("end_stop", ""))
    for left, right in (("(", ")"), ("（", "）")):
        suffix = f"{left}{start}--{end}{right}"
        if start and end and name.endswith(suffix):
            return name[:-len(suffix)].strip()
    # 兼容字段缺失的旧响应：普通线路名称取第一个括号前文本。
    return route_label(name)


def normalize_line_name(value: str) -> str:
    text = value.strip().replace("（", "(").replace("）", ")")
    text = re.sub(r"\s+", "", text)
    text = re.sub(r"\((?:环线|高峰线)\)$", "", text)
    text = re.sub(r"(?:环线|高峰线)$", "", text)
    text = re.sub(r"^高峰线(?=\d)", "", text)
    if re.fullmatch(r"\d+线", text):
        text = text[:-1] + "路"
    return text


def line_key(value: str, *, response_name: bool = False) -> str:
    return normalize_line_name(route_label(value) if response_name else value)


def choose_candidates(query: str, candidates: Iterable[dict[str, Any]]) -> tuple[str, list[dict[str, Any]], str]:
    query_key = line_key(query)
    allowed_labels = MATCH_LABEL_OVERRIDES.get(query)
    allowed_endpoints = MATCH_ENDPOINT_OVERRIDES.get(query, set())
    eligible = []
    for item in candidates:
        if str(item.get("citycode", "")) != SHANGHAI_CITYCODE:
            continue
        label = response_route_label(item)
        endpoints = frozenset(filter(None, (str(item.get("start_stop", "")).strip(),
                                             str(item.get("end_stop", "")).strip())))
        if ((allowed_labels and label in allowed_labels)
                or (allowed_endpoints and endpoints in allowed_endpoints)
                or (not allowed_labels and not allowed_endpoints and line_key(label) == query_key)):
            eligible.append(item)
    if not eligible:
        return "not_found", [], "没有名称与城市均匹配的高德线路"
    labels: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for item in eligible:
        labels[response_route_label(item)].append(item)
    # 某些清单项经人工确认对应高德的多个方向标签，应整体纳入。
    if len(labels) > 1 and not allowed_labels:
        return "ambiguous", eligible, f"匹配到多个线路标签: {', '.join(sorted(labels))}"
    return "matched", eligible, ""


def parse_location(value: str) -> tuple[float, float] | None:
    try:
        longitude, latitude = (float(part) for part in value.split(",", 1))
        return longitude, latitude
    except (AttributeError, TypeError, ValueError):
        return None


def validate_route(route: dict[str, Any]) -> list[str]:
    """原始高德候选方向的基础校验：站点、坐标、走向、票价字段。

    校验不通过的方向不会进入 eligible_routes（fetch 里与 is_eligible_price
    一起把关），所以这里新增的走向与票价检查能拦住“缺 polyline 被降级成
    站点连线”“起步价大于总票价”这类数据质量问题。
    """
    errors: list[str] = []
    stops = route.get("busstops") or []
    if not stops:
        errors.append("没有站点")
    polyline = str(route.get("polylines") or route.get("polyline") or "").strip()
    if not polyline:
        errors.append("缺少线路走向（polylines）")
    for index, stop in enumerate(stops, 1):
        location = parse_location(stop.get("location", ""))
        if not stop.get("name"):
            errors.append(f"第 {index} 站缺少站名")
        if location is None:
            errors.append(f"第 {index} 站缺少有效坐标")
        elif not (-180 <= location[0] <= 180 and -90 <= location[1] <= 90):
            errors.append(f"第 {index} 站坐标超出合法经纬度范围: {stop.get('location')}")
    basic = _parse_price(route.get("basic_price"))
    total = _parse_price(route.get("total_price"))
    if route.get("basic_price") and basic is None:
        errors.append(f"起步价不是数字: {route.get('basic_price')}")
    if route.get("total_price") and total is None:
        errors.append(f"总票价不是数字: {route.get('total_price')}")
    if basic is not None and basic < 0:
        errors.append(f"起步价为负数: {route.get('basic_price')}")
    if total is not None and total < 0:
        errors.append(f"总票价为负数: {route.get('total_price')}")
    # 高德把免费线路总票价记为 0，起步价字段仍常为 1，属已知写法而非矛盾；
    # 这类方向按 fixed_zero 纳入，不在此拦截。
    if basic is not None and total is not None and total > 0 and basic > total:
        errors.append(f"起步价 {route.get('basic_price')} 大于总票价 {route.get('total_price')}")
    return errors


def _parse_price(value: Any) -> float | None:
    """票价字段转数字；缺失返回 None，无法解析抛回给调用方判为错误。"""
    if value is None or value == "":
        return None
    try:
        return float(str(value).strip())
    except (TypeError, ValueError):
        return None


def price_category(route: dict[str, Any]) -> str:
    price = str(route.get("total_price", "")).strip()
    if price == "1":
        return "one_yuan"
    if not price:
        return "missing_price"
    if price == "0":
        return "zero_price"
    return "non_one_yuan"


def effective_prices(route: dict[str, Any], query: str = "") -> dict[str, Any]:
    override = fare_override(route, query)
    if not override:
        return route
    return route | override


def is_eligible_price(route: dict[str, Any], query: str = "") -> bool:
    """纳入固定 0/1 元，及高德明确标为 1 元起步的线路方向。"""
    effective = effective_prices(route, query)
    return (price_category(effective) in {"one_yuan", "zero_price"}
            or str(effective.get("basic_price", "")).strip() == "1")


def fare_type(route: dict[str, Any], query: str = "") -> str:
    route = effective_prices(route, query)
    category = price_category(route)
    if category == "one_yuan":
        return "fixed_one"
    if category == "zero_price":
        return "fixed_zero"
    if str(route.get("basic_price", "")).strip() == "1":
        return "starts_at_one"
    return "other"


# ===================== 票价人工修正注册表（唯一入口） =====================
#
# 两层口径，按需选用，都集中在本文件，避免“同名不同义”的两套表各自蔓延：
#
# 1) FARE_OVERRIDES_BY_ID：按高德线路 ID 在 interpret_amap_response（fetch）里
#    改写候选 dict——修正值会写进 data/raw 原始文件，并被 raw_signature 感知
#    （改这里会触发该线路的重抓比对）。仅用于必须从源头改的场景（如高德把
#    同名线路的两个方向标错）。
#
# 2) FARE_OVERRIDES / FARE_ROUTE_OVERRIDES：按清单线路名（或 清单名 + 高德
#    方向 ID）在 serialize_route 输出层生效，raw 保留高德原始值并写入
#    original_* 字段。日常新增修正优先用这一层；同名线路只有一个方向错时
#    用 FARE_ROUTE_OVERRIDES。
#
# 修改任一层后重跑相关线路的抓取即可；两层同时命中同一条方向时，ID 层先改
# raw、名称层再在输出层覆盖，以名称层的值（含 original_* 记录）为准。

FARE_OVERRIDES_BY_ID = {
    # 松莘线区间反向（900000155490）被高德错标为 1-9 元，实际两方向均为 1-3 元。
    "900000155490": ("1", "3"),
}

FARE_OVERRIDES = {
    # 高德原始总票价为 0；经人工查证后按 1 元起步、最高 5 元展示。
    "松莘线B线(辰花路区间)": {"basic_price": "1", "total_price": "5"},
    # 人工核实为免费线路，高德原始票价字段为 2 元。
    "保税区5号线长线": {"basic_price": "0", "total_price": "0"},
    # 人工核实为固定1元，高德原始票价字段误标为2元。
    "祝桥2路区间": {"basic_price": "1", "total_price": "1"},
}

# 仅修正指定高德线路方向，避免影响同名线路的其他方向。
FARE_ROUTE_OVERRIDES = {
    # 人工核实青村2线为固定1元；高德仅将申隆一村站→陶宅村站误标为2元。
    ("青村2线", "310100015848"): {"basic_price": "1", "total_price": "1"},
}


def fare_override(route: dict[str, Any], query: str) -> dict[str, Any] | None:
    route_override = FARE_ROUTE_OVERRIDES.get((query, str(route.get("id", ""))))
    return route_override or FARE_OVERRIDES.get(query)


def serialize_route(query: str, route: dict[str, Any], source: str) -> dict[str, Any]:
    stops = []
    for sequence, stop in enumerate(route.get("busstops") or [], 1):
        location = parse_location(stop.get("location", ""))
        stops.append({"sequence": sequence, "name": stop.get("name", ""),
                      "amap_stop_id": stop.get("id", ""),
                      "longitude": location[0] if location else None,
                      "latitude": location[1] if location else None})
    source_basic_price = route.get("basic_price", "")
    source_total_price = route.get("total_price", "")
    override = fare_override(route, query)
    output_basic_price = override["basic_price"] if override else source_basic_price
    output_total_price = override["total_price"] if override else source_total_price
    output_fare_type = fare_type(route, query)
    return {"source_line_name": query, "amap_line_name": route.get("name", ""),
            "amap_line_id": route.get("id", ""),
            "direction": f"{route.get('start_stop', '')}--{route.get('end_stop', '')}",
            "start_stop": route.get("start_stop", ""), "end_stop": route.get("end_stop", ""),
            "basic_price": output_basic_price, "total_price": output_total_price,
            "original_basic_price": source_basic_price if override else None,
            "original_total_price": source_total_price if override else None,
            "fare_type": output_fare_type,
            "price_note": "按人工核实修正票价；高德原始票价保留于 original_* 字段" if override else "",
            "coordinate_system": "GCJ-02", "polyline": route.get("polyline", ""),
            "source": source, "stops": stops}
