"""把线路数据切成「轻量索引 + 概览几何 + 按线路明细几何」，供地图前端按需加载。

背景：`dist/data/eligible_routes.json` 约 9.2MB，其中约 5MB 是公交线路的逐点走向
（polyline）。地图首页只需要「线路/站点清单」就能完成检索与统计，线路走向可以在
首屏之后异步补上，个别线路的精细走向则等用户真正打开这条线路时再拉取。

本脚本产出的文件（全部是静态 JSON，直接跟随 dist 部署）：

    dist/data/map/index.json            线路元数据 + 紧凑站点表（首屏唯一必需的数据）
    dist/data/map/geometry-overview.json 全线路简化走向（首屏后空闲加载，先出轮廓）
    dist/data/map/geometry-full.json     全线路原始精度走向（随后后台加载并整体替换）
    dist/data/map/lines/<slug>.json      单条线路的原始精度走向（选中线路时按需加载）
    dist/data/map/lines/manifest.json    明细文件清单，便于排查

`index.json` 用字典 + 数组压缩站点：站点名和 amap 站点 id 各存一份字典，站点本身写成
[name, longitude, latitude, sequence, stopId] 的数组，前端由 `map-data-codec.js` 还原成
与 `eligible_routes.json` 完全一致的字段结构，因此原有代码无需改动。

已撤销线路在 EXCLUDED_LINES 中登记，只从地图产物里剔除；源文件与原始数据保留。

用法：
    python tools/build_map_index.py           # 源数据有变化才重建，否则直接跳过
    python tools/build_map_index.py --force   # 无条件重建
    python tools/build_map_index.py --check   # 只校验索引与源数据是否一致（CI 用）

若未安装 pypinyin，脚本会退化为沿用上一次生成的拼音首字母表（若存在），
不会破坏已有的拼音检索能力。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "data" / "processed" / "eligible_routes.json"
DIST_DATA = ROOT / "bus_visualization" / "dist" / "data"
TARGET = DIST_DATA / "map"
LINES_DIR = TARGET / "lines"


def set_paths(source=None, dist_data=None):
    """覆盖默认路径；CI 归档历史版本时，源与目标都在归档目录里。"""
    global SOURCE, DIST_DATA, TARGET, LINES_DIR
    if source is not None:
        SOURCE = Path(source)
    if dist_data is not None:
        DIST_DATA = Path(dist_data)
        TARGET = DIST_DATA / "map"
        LINES_DIR = TARGET / "lines"


FORMAT_INDEX = "shanghai-bus-map-index@1"
FORMAT_OVERVIEW = "shanghai-bus-map-geometry@1"
FORMAT_MANIFEST = "shanghai-bus-map-line-manifest@1"

# 已撤销线路：只从地图产物（索引 / 走向 / 按线路明细）中剔除。
# data/raw/ 与 data/processed/ 里的原始抓取数据一律保留，便于日后核对；
# 线路名必须与 eligible_routes.json 的 source_line_name 完全一致。
# 新增撤销线路时改这里，然后重新运行 python bus_visualization/sync_data.py --force-index。
EXCLUDED_LINES = frozenset({"嘉定区江桥医院免费健康直通车"})

# 概览走向的抽稀容差（米）。首屏只需看清线路大致走廊，25 米误差在任何缩放级别
# 下都不超过 2 个像素，但能把走向点数压到原来的三分之一左右。
OVERVIEW_TOLERANCE_METERS = 25
OVERVIEW_DECIMALS = 5
DETAIL_DECIMALS = 6


def load_routes() -> list[dict]:
    if not SOURCE.exists():
        raise SystemExit(f"未找到线路数据：{SOURCE}（先运行数据处理流程）")
    with SOURCE.open(encoding="utf-8") as handle:
        routes = json.load(handle)
    if not isinstance(routes, list) or not routes:
        raise SystemExit("线路数据为空或格式不正确")
    return routes


def exclusion_fingerprint() -> str:
    """撤销清单的内容指纹；清单变动也要让索引与几何失效并触发重建。"""
    payload = "\n".join(sorted(EXCLUDED_LINES)).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def filter_map_routes(routes: list[dict]) -> list[dict]:
    """剔除已撤销线路；前端完整数据与地图索引共用这一处口径。"""
    return [route for route in routes
            if route.get("source_line_name") not in EXCLUDED_LINES]


def route_key(route: dict) -> str:
    return f"{route.get('source_line_name', '')}|{route.get('amap_line_id', '')}"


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


def format_polyline(points: list[tuple[float, float]], decimals: int) -> str:
    return ";".join(f"{longitude:.{decimals}f},{latitude:.{decimals}f}"
                    for longitude, latitude in points)


def perpendicular_distance(point, start, end) -> float:
    """点到线段 start-end 的近似距离（按上海纬度把经度差折算成米）。"""
    px, py = point
    ax, ay = start
    bx, by = end
    scale = math.cos(math.radians(31.2))
    dx = (bx - ax) * scale
    dy = by - ay
    length_squared = dx * dx + dy * dy
    if length_squared <= 0:
        dx = (px - ax) * scale
        dy = py - ay
        return math.hypot(dx, dy) * 111320
    projection = (((px - ax) * scale) * dx + (py - ay) * dy) / length_squared
    projection = max(0.0, min(1.0, projection))
    offset_x = (px - ax) * scale - projection * dx
    offset_y = py - ay - projection * dy
    return math.hypot(offset_x, offset_y) * 111320


def simplify(points: list[tuple[float, float]], tolerance: float) -> list[tuple[float, float]]:
    """Douglas-Peucker 抽稀，用显式栈避免递归过深。"""
    if len(points) <= 2:
        return points
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        first, last = stack.pop()
        if last <= first + 1:
            continue
        worst_index = -1
        worst_distance = tolerance
        for index in range(first + 1, last):
            distance = perpendicular_distance(points[index], points[first], points[last])
            if distance > worst_distance:
                worst_distance = distance
                worst_index = index
        if worst_index >= 0:
            keep[worst_index] = True
            stack.append((first, worst_index))
            stack.append((worst_index, last))
    return [point for point, marked in zip(points, keep) if marked]


def fnv1a64_slug(value: str) -> str:
    """FNV-1a 64 位哈希的前 12 位十六进制，作为按线路明细文件名。"""
    digest = 0xcbf29ce484222325
    for byte in value.encode("utf-8"):
        digest ^= byte
        digest = (digest * 0x100000001B3) & 0xFFFFFFFFFFFFFFFF
    return f"{digest:016x}"[:12]


class Dictionary:
    """字符串去重字典：相同值只存一次，索引从 0 开始。"""

    def __init__(self) -> None:
        self.index: dict[str, int] = {}
        self.values: list[str] = []

    def add(self, value) -> int:
        text = "" if value is None else str(value)
        if text in self.index:
            return self.index[text]
        position = len(self.values)
        self.index[text] = position
        self.values.append(text)
        return position


def pinyin_initials_table(texts: list[str], previous: dict[str, str] | None) -> dict[str, str]:
    """为数据中出现的汉字生成单字拼音首字母表；无 pypinyin 时沿用旧表。"""
    characters = {char for text in texts for char in text if "\u4e00" <= char <= "\u9fff"}
    table: dict[str, str] = {}
    try:
        from pypinyin import lazy_pinyin  # type: ignore
    except ImportError:
        if previous:
            table = {char: value for char, value in previous.items() if char in characters}
        missing = len(characters) - len(table)
        if missing:
            print(f"  ! 未安装 pypinyin，{missing} 个汉字缺少拼音首字母（可 pip install pypinyin 后重跑）")
        return table

    for char in sorted(characters):
        syllables = lazy_pinyin(char)
        if syllables and syllables[0]:
            table[char] = syllables[0][0].lower()
    return table


def source_digest() -> tuple[str, int]:
    """源数据的内容指纹。用内容而不是 mtime 判断新鲜度：CI 重新 checkout 会改 mtime，
    但内容没变就不该触发重建；反过来内容变了但 mtime 相同也必须重建。"""
    digest = hashlib.sha256()
    size = 0
    with SOURCE.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def read_json(path: Path) -> dict | None:
    if not path.exists():
        return None
    try:
        with path.open(encoding="utf-8") as handle:
            payload = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return None
    return payload if isinstance(payload, dict) else None


def verify(digest: str | None = None) -> list[str]:
    """检查 dist/data/map 下的产物与源数据是否一致，返回问题列表（空表示一致）。"""
    problems: list[str] = []
    if not SOURCE.exists():
        return [f"源数据缺失：{SOURCE.relative_to(ROOT)}"]

    if digest is None:
        digest, _ = source_digest()
    excluded_sha = exclusion_fingerprint()

    index = read_json(TARGET / "index.json")
    if index is None:
        return [f"索引缺失或不是合法 JSON：{(TARGET / 'index.json').relative_to(ROOT)}"]
    if index.get("format") != FORMAT_INDEX:
        problems.append(f"索引格式标记异常：{index.get('format')!r}，期望 {FORMAT_INDEX!r}")

    source = index.get("source") or {}
    recorded = source.get("sha256")
    if recorded is None:
        problems.append("索引未记录源数据 sha256（旧版索引），无法确认新鲜度")
    elif recorded != digest:
        problems.append(
            f"索引与源数据不一致：索引 sha256 {recorded[:12]}…，当前源数据 {digest[:12]}…")
    if source.get("excluded_lines_sha256") != excluded_sha:
        problems.append("索引未反映当前撤销线路清单，请重建索引")

    overview = read_json(TARGET / "geometry-overview.json")
    if overview is None:
        problems.append(f"概览几何缺失：{(TARGET / 'geometry-overview.json').relative_to(ROOT)}")
    elif overview.get("format") != FORMAT_OVERVIEW:
        problems.append(f"概览几何格式标记异常：{overview.get('format')!r}")

    # 全量原始精度走向：首屏之后整体替换概览，因此必须与当前源数据同源。
    full = read_json(TARGET / "geometry-full.json")
    if full is None:
        problems.append(f"完整几何缺失：{(TARGET / 'geometry-full.json').relative_to(ROOT)}")
    elif full.get("format") != FORMAT_OVERVIEW:
        problems.append(f"完整几何格式标记异常：{full.get('format')!r}")
    else:
        full_source = full.get("source") or {}
        recorded_full = full_source.get("sha256")
        if recorded_full != digest:
            problems.append(
                f"完整几何与源数据不一致：{str(recorded_full)[:12]}…，当前源数据 {digest[:12]}…")
        if full_source.get("excluded_lines_sha256") != excluded_sha:
            problems.append("完整几何未反映当前撤销线路清单，请重建索引")

    manifest = read_json(LINES_DIR / "manifest.json")
    if manifest is None:
        problems.append(f"明细清单缺失：{(LINES_DIR / 'manifest.json').relative_to(ROOT)}")
        return problems
    if manifest.get("format") != FORMAT_MANIFEST:
        problems.append(f"明细清单格式标记异常：{manifest.get('format')!r}")

    entries = manifest.get("lines") or {}
    if not isinstance(entries, dict) or not entries:
        problems.append("明细清单为空，线路明细文件可能未生成")
        return problems

    expected = set()
    for line_name, item in entries.items():
        slug = (item or {}).get("slug")
        if not slug:
            problems.append(f"明细清单缺 slug：{line_name}")
            continue
        expected.add(f"{slug}.json")
        detailed_path = LINES_DIR / f"{slug}.json"
        if not detailed_path.exists():
            problems.append(f"明细文件缺失：lines/{slug}.json（{line_name}）")
        else:
            size = detailed_path.stat().st_size
            if item.get("bytes") != size:
                problems.append(
                    f"明细文件大小与清单不符：lines/{slug}.json {size}B ≠ {item.get('bytes')}B")

    actual = {path.name for path in LINES_DIR.glob("*.json")} - {"manifest.json"}
    orphans = sorted(actual - expected)
    if orphans:
        sample = "、".join(orphans[:3]) + ("…" if len(orphans) > 3 else "")
        problems.append(f"存在 {len(orphans)} 个清单外的残留明细文件：{sample}")

    return problems


def build(force: bool = False) -> bool:
    source_routes = load_routes()
    # 原始数据仍是全量，只有地图产物按撤销清单裁剪。
    routes = filter_map_routes(source_routes)
    excluded_count = len(source_routes) - len(routes)
    digest, source_size = source_digest()
    excluded_sha = exclusion_fingerprint()

    if not force:
        problems = verify(digest)
        if not problems:
            print(f"索引已是最新（源数据 sha256 {digest[:12]}…），跳过重建；需强制重建请加 --force")
            return False

    started = time.time()

    line_dict = Dictionary()
    stop_name_dict = Dictionary()
    stop_id_dict = Dictionary()

    compact_routes: list[dict] = []
    overview_geometry: dict[str, str] = {}
    full_geometry: dict[str, str] = {}
    detail_by_line: dict[str, dict[str, str]] = {}
    all_names: list[str] = []
    min_latitude = min_longitude = math.inf
    max_latitude = max_longitude = -math.inf
    total_positions = 0
    simplified_points = 0
    original_points = 0

    for route in routes:
        line_name = str(route.get("source_line_name") or "")
        key = route_key(route)
        stops = [stop for stop in route.get("stops") or [] if isinstance(stop, dict)]
        compact_stops = []
        for position, stop in enumerate(stops):
            name = str(stop.get("name") or "")
            all_names.append(name)
            longitude = stop.get("longitude")
            latitude = stop.get("latitude")
            sequence = stop.get("sequence")
            if not isinstance(sequence, int):
                sequence = position + 1
            compact_stops.append([
                stop_name_dict.add(name),
                round(float(longitude), DETAIL_DECIMALS) if isinstance(longitude, (int, float)) else None,
                round(float(latitude), DETAIL_DECIMALS) if isinstance(latitude, (int, float)) else None,
                sequence,
                stop_id_dict.add(stop.get("amap_stop_id") or ""),
            ])
            if isinstance(longitude, (int, float)) and isinstance(latitude, (int, float)):
                total_positions += 1
                min_longitude = min(min_longitude, longitude)
                max_longitude = max(max_longitude, longitude)
                min_latitude = min(min_latitude, latitude)
                max_latitude = max(max_latitude, latitude)

        compact_routes.append({
            "l": line_dict.add(line_name),
            "i": str(route.get("amap_line_id") or ""),
            "d": str(route.get("direction") or ""),
            "f": str(route.get("fare_type") or ""),
            "b": route.get("basic_price"),
            "t": route.get("total_price"),
            "s": compact_stops,
        })
        all_names.append(line_name)

        points = parse_polyline(route.get("polyline"))
        if len(points) > 1:
            detailed = format_polyline(points, DETAIL_DECIMALS)
            detail_by_line.setdefault(line_name, {})[key] = detailed
            full_geometry[key] = detailed
            original_points += len(points)
            reduced = simplify(points, OVERVIEW_TOLERANCE_METERS)
            simplified_points += len(reduced)
            overview_geometry[key] = format_polyline(reduced, OVERVIEW_DECIMALS)

    previous_initials = None
    previous_path = TARGET / "index.json"
    if previous_path.exists():
        try:
            with previous_path.open(encoding="utf-8") as handle:
                previous_initials = json.load(handle).get("initials")
        except (OSError, json.JSONDecodeError):
            previous_initials = None

    initials = pinyin_initials_table(all_names, previous_initials)

    TARGET.mkdir(parents=True, exist_ok=True)
    LINES_DIR.mkdir(parents=True, exist_ok=True)

    index_payload = {
        "format": FORMAT_INDEX,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "source": {
            "file": "eligible_routes.json",
            "sha256": digest,
            "bytes": source_size,
            "source_mtime": time.strftime(
                "%Y-%m-%dT%H:%M:%S%z", time.localtime(SOURCE.stat().st_mtime)),
            # 只记数量与指纹，不把撤销线路名写进前端数据。
            "source_routes_total": len(source_routes),
            "excluded_routes": excluded_count,
            "excluded_lines_sha256": excluded_sha,
            "routes": len(routes),
            "lines": len(line_dict.values),
            "stop_positions": total_positions,
            "polyline_points": original_points,
            "overview_points": simplified_points,
        },
        "bounds": [[round(min_latitude, 6), round(min_longitude, 6)],
                   [round(max_latitude, 6), round(max_longitude, 6)]],
        "lines": line_dict.values,
        "stop_names": stop_name_dict.values,
        "stop_ids": stop_id_dict.values,
        "routes": compact_routes,
        "initials": initials,
    }

    manifest: dict[str, dict] = {}
    for line_name, geometry in detail_by_line.items():
        # 与前端 map-plus.js 中的 lineSlug() 保持同一算法（FNV-1a 64 位），
        # 前端无需额外请求清单即可拼出按需加载的文件名。
        slug = fnv1a64_slug(line_name)
        payload = {"line": line_name, "geometry": geometry}
        path = LINES_DIR / f"{slug}.json"
        with path.open("w", encoding="utf-8", newline="\n") as handle:
            json.dump(payload, handle, ensure_ascii=False, separators=(",", ":"))
        manifest[line_name] = {"slug": slug, "routes": len(geometry), "bytes": path.stat().st_size}

    generated = [
        (TARGET / "index.json", index_payload),
        (TARGET / "geometry-overview.json", {
            "format": FORMAT_OVERVIEW,
            "tolerance_meters": OVERVIEW_TOLERANCE_METERS,
            "geometry": overview_geometry,
        }),
        (TARGET / "geometry-full.json", {
            # 与概览同结构，前端复用同一个解码器；区别只是走向未经抽稀。
            "format": FORMAT_OVERVIEW,
            "source": {"sha256": digest, "routes": len(full_geometry),
                       "excluded_lines_sha256": excluded_sha},
            "geometry": full_geometry,
        }),
        (LINES_DIR / "manifest.json", {
            "format": FORMAT_MANIFEST,
            "lines": manifest,
        }),
    ]
    for path, payload in generated:
        with path.open("w", encoding="utf-8", newline="\n") as handle:
            json.dump(payload, handle, ensure_ascii=False, separators=(",", ":"))

    # 线路被删改后旧的明细文件会留在目录里，虽不影响前端（按 slug 直接取），
    # 但会一直跟代码库一起部署，顺手清掉。
    expected = {f"{item['slug']}.json" for item in manifest.values()}
    removed = 0
    for path in LINES_DIR.glob("*.json"):
        if path.name != "manifest.json" and path.name not in expected:
            path.unlink()
            removed += 1

    source_bytes = SOURCE.stat().st_size
    index_bytes = (TARGET / "index.json").stat().st_size
    overview_bytes = (TARGET / "geometry-overview.json").stat().st_size
    full_bytes = (TARGET / "geometry-full.json").stat().st_size
    detail_bytes = sum(item["bytes"] for item in manifest.values())
    print(f"线路 {len(routes)} 条 / 线路名 {len(line_dict.values)} 个 / 站点位置 {total_positions} 个")
    print(f"撤销线路 {excluded_count} 个方向未进入地图（原始数据仍保留）")
    print(f"汉字首字母表 {len(initials)} 个字符")
    print(f"走向点数：原始 {original_points} → 概览 {simplified_points}")
    print(f"index.json {index_bytes / 1048576:.2f}MB（源 {source_bytes / 1048576:.2f}MB）")
    print(f"geometry-overview.json {overview_bytes / 1048576:.2f}MB")
    print(f"geometry-full.json {full_bytes / 1048576:.2f}MB（全量原始精度）")
    print(f"按线路明细 {len(manifest)} 个文件 共 {detail_bytes / 1048576:.2f}MB")
    if removed:
        print(f"清理残留明细文件 {removed} 个")
    print(f"耗时 {time.time() - started:.1f}s")
    return True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="生成/校验地图前端用的轻量数据索引")
    parser.add_argument("--check", action="store_true",
                        help="只校验索引与源数据是否一致，不一致时以非零状态退出")
    parser.add_argument("--force", action="store_true", help="忽略新鲜度判断，强制重建")
    args = parser.parse_args(argv)

    if args.check:
        problems = verify()
        if problems:
            print("索引校验未通过：", file=sys.stderr)
            for problem in problems:
                print(f"  - {problem}", file=sys.stderr)
            print("请运行 python tools/build_map_index.py 重建索引。", file=sys.stderr)
            return 1
        digest, _ = source_digest()
        print(f"索引校验通过：与源数据 sha256 {digest[:12]}… 一致")
        return 0

    build(force=args.force)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
