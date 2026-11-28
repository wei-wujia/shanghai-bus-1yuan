"""地图撤销线路清单：只从地图产物剔除，原始数据保留。"""
import importlib.util
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parent.parent
INDEX_SCRIPT = ROOT / "tools" / "build_map_index.py"
BOOTSTRAP_SCRIPT = ROOT / "bus_visualization" / "dist" / "map-data-bootstrap.js"
CANCELLED_LINE = "嘉定区江桥医院免费健康直通车"

spec = importlib.util.spec_from_file_location("build_map_index_for_test", INDEX_SCRIPT)
build_map_index = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build_map_index)


class MapExclusionTests(unittest.TestCase):

    def test_cancelled_line_is_registered(self):
        self.assertIn(CANCELLED_LINE, build_map_index.EXCLUDED_LINES)

    def test_filter_removes_all_directions_but_keeps_other_lines(self):
        routes = [
            {"source_line_name": CANCELLED_LINE, "amap_line_id": "a"},
            {"source_line_name": CANCELLED_LINE, "amap_line_id": "b"},
            {"source_line_name": "1001路", "amap_line_id": "c"},
        ]
        kept = build_map_index.filter_map_routes(routes)
        self.assertEqual([route["amap_line_id"] for route in kept], ["c"])

    def test_source_keeps_line_while_map_drops_it(self):
        source = build_map_index.load_routes()
        self.assertIn(CANCELLED_LINE,
                      {route.get("source_line_name") for route in source})
        compact = build_map_index.filter_map_routes(source)
        self.assertNotIn(CANCELLED_LINE,
                         {route.get("source_line_name") for route in compact})

    def test_frontend_exclusion_list_matches(self):
        # 前端兜底过滤与构建清单必须一致，否则回退路径会漏掉撤销线路。
        text = BOOTSTRAP_SCRIPT.read_text(encoding="utf-8")
        match = re.search(r"const EXCLUDED_LINES = new Set\(\[([^\]]*)\]\);", text)
        self.assertIsNotNone(match, "前端未找到 EXCLUDED_LINES 清单")
        frontend = set(re.findall(r"'([^']+)'", match.group(1)))
        self.assertEqual(frontend, set(build_map_index.EXCLUDED_LINES))

    def test_fingerprint_is_stable_hex(self):
        fingerprint = build_map_index.exclusion_fingerprint()
        self.assertEqual(len(fingerprint), 64)
        self.assertEqual(fingerprint, build_map_index.exclusion_fingerprint())


if __name__ == "__main__":
    unittest.main()
