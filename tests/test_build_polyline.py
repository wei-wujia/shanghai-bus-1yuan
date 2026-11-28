"""道路折线拼接工具：测借路段、方向与拼接去重。"""
import importlib.util
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parent.parent
TOOLS = ROOT / "tools"
if str(TOOLS) not in str(sys.path):
    sys.path.insert(0, str(TOOLS))
spec = importlib.util.spec_from_file_location("build_polyline", TOOLS / "build_polyline.py")
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)


class BuildPolylineTests(unittest.TestCase):

    def test_distance_meters(self):
        # 上海纬度下，经度差 0.001 约 95 米。
        distance = tool.distance_meters((121.4, 31.2), (121.401, 31.2))
        self.assertTrue(90 < distance < 100, distance)

    def test_borrow_segment_reuses_existing_road(self):
        # 一条沿经线走的路，两站落在折线上。
        road = [(121.4, 31.20), (121.4, 31.205), (121.4, 31.21), (121.4, 31.215)]
        segment = tool.borrow_segment((121.4, 31.20), (121.4, 31.21), [road])
        self.assertIsNotNone(segment)
        self.assertEqual(segment[0], (121.4, 31.20))
        self.assertEqual(segment[-1], (121.4, 31.21))

    def test_borrow_segment_respects_direction(self):
        road = [(121.4, 31.20), (121.4, 31.205), (121.4, 31.21), (121.4, 31.215)]
        segment = tool.borrow_segment((121.4, 31.215), (121.4, 31.205), [road])
        self.assertEqual(segment[0], (121.4, 31.215))
        self.assertEqual(segment[-1], (121.4, 31.205))

    def test_borrow_segment_rejects_far_stops(self):
        road = [(121.4, 31.20), (121.4, 31.21)]
        self.assertIsNone(tool.borrow_segment((121.9, 31.2), (121.4, 31.21), [road]))

    def test_join_segments_drops_duplicate_endpoint(self):
        joined = tool.join_segments([
            [(121.4, 31.20), (121.4, 31.21)],
            [(121.4, 31.21), (121.4, 31.22)],
        ])
        self.assertEqual(joined, [(121.4, 31.20), (121.4, 31.21), (121.4, 31.22)])

    def test_normalize_stop_name(self):
        self.assertEqual(tool.normalize_stop_name(" 航头 站（南） "), "航头站(南)")
        self.assertEqual(tool.normalize_stop_name("明兴路申浜路(公交站)"), "明兴路申浜路(公交站)")

    def test_format_polyline(self):
        text = tool.format_polyline([(121.4, 31.2), (121.5, 31.3)])
        self.assertEqual(text, "121.400000,31.200000;121.500000,31.300000")


if __name__ == "__main__":
    unittest.main()
