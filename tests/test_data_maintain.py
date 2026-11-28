"""数据维护工具（改线监测 / 标注校验 / 区间迁移）的单元测试。

运行：python -m unittest tests.test_data_maintain -v
"""

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "tools") not in sys.path:
    sys.path.insert(0, str(ROOT / "tools"))

from datamaint import diffing, lint, migrate, snapshot  # noqa: E402


def make_route(line="测试线", route_id="r1", direction="A--D", stops=None,
               basic_price="1", total_price="5", fare_type="starts_at_one",
               polyline="121.5,31.2;121.6,31.3"):
    stops = stops or [
        {"sequence": 1, "name": "A", "longitude": 121.50, "latitude": 31.20},
        {"sequence": 2, "name": "B", "longitude": 121.55, "latitude": 31.24},
        {"sequence": 3, "name": "C", "longitude": 121.60, "latitude": 31.28},
        {"sequence": 4, "name": "D", "longitude": 121.65, "latitude": 31.32},
    ]
    return {
        "source_line_name": line,
        "amap_line_name": f"{line}({direction})",
        "amap_line_id": route_id,
        "direction": direction,
        "start_stop": stops[0]["name"],
        "end_stop": stops[-1]["name"],
        "basic_price": basic_price,
        "total_price": total_price,
        "original_basic_price": None,
        "original_total_price": None,
        "fare_type": fare_type,
        "price_note": "",
        "coordinate_system": "GCJ-02",
        "polyline": polyline,
        "source": "test",
        "stops": stops,
    }


def make_entry(route, rows):
    """按 (站序 -> 最远到站名) 造一条标注。"""
    stops = route["stops"]
    parsed = []
    for index, stop in enumerate(stops, 1):
        farthest_name = rows.get(index)
        farthest_sequence = None
        if farthest_name:
            matches = [position for position, item in enumerate(stops, 1)
                       if item["name"] == farthest_name and position > index]
            farthest_sequence = matches[-1] if matches else None
        parsed.append({
            "sequence": index,
            "name": stop["name"],
            "farthest_sequence": farthest_sequence,
            "farthest_stop": farthest_name if farthest_sequence else None,
        })
    return {
        "route_key": f"{route['source_line_name']}|{route['amap_line_id']}",
        "source_line_name": route["source_line_name"],
        "amap_line_id": route["amap_line_id"],
        "direction": route["direction"],
        "start_stop": route["start_stop"],
        "end_stop": route["end_stop"],
        "source_file": "测试.txt",
        "stops": parsed,
        "visible_stop_sequences": [item["sequence"] for item in parsed],
        "visible_runs": [],
    }


def reverse_stops(stops):
    """反向方向的站点顺序与正向相反。"""
    reversed_stops = []
    for index, stop in enumerate(stops):
        copied = dict(stop)
        copied["sequence"] = len(stops) - index
        reversed_stops.append(copied)
    return list(reversed(reversed_stops))


class SnapshotTests(unittest.TestCase):
    def test_capture_keeps_what_diffing_needs(self):
        route = make_route()
        snap = snapshot.capture([route], captured_at="2026-01-01T00:00:00+0800")
        record = snap["routes"]["测试线|r1"]
        self.assertEqual(snap["format"], snapshot.SNAPSHOT_FORMAT)
        self.assertEqual(record["line"], "测试线")
        self.assertEqual(record["total_price"], "5")
        self.assertEqual([stop["n"] for stop in record["stops"]], ["A", "B", "C", "D"])
        self.assertTrue(record["polyline_sha"])

    def test_read_snapshot_rejects_foreign_payload(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "baseline.json"
            path.write_text(json.dumps({"format": "别的"}), encoding="utf-8")
            self.assertIsNone(snapshot.read_snapshot(path))


class DiffTests(unittest.TestCase):
    def base(self):
        return snapshot.capture([make_route()], captured_at="2026-01-01T00:00:00+0800")

    def test_reports_added_and_removed_directions(self):
        before = self.base()
        after = snapshot.capture([make_route(route_id="r2")])
        result = diffing.diff_snapshots(before, after)
        statuses = {entry["route_key"]: entry["status"] for entry in result["lines"][0]["directions"]}
        self.assertEqual(statuses["测试线|r1"], "removed")
        self.assertEqual(statuses["测试线|r2"], "added")
        self.assertEqual(result["summary"]["added"], 1)
        self.assertEqual(result["summary"]["removed"], 1)

    def test_detects_added_and_renamed_stops(self):
        before = self.base()
        stops = make_route()["stops"]
        stops.insert(2, {"sequence": 3, "name": "B2", "longitude": 121.575, "latitude": 31.26})
        stops[3] = {"sequence": 4, "name": "C东", "longitude": 121.60, "latitude": 31.28}
        after = snapshot.capture([make_route(stops=stops)])
        result = diffing.diff_snapshots(before, after)
        detail = next(change["detail"] for change in result["lines"][0]["directions"][0]["changes"]
                      if change["kind"] == "stops")
        self.assertIn("B2", detail["added"])
        self.assertTrue(any(item["from"] == "C" and item["to"] == "C东"
                            for item in detail["renamed"]))

    def test_detects_removed_stop(self):
        before = self.base()
        stops = [stop for stop in make_route()["stops"] if stop["name"] != "C"]
        after = snapshot.capture([make_route(stops=stops)])
        result = diffing.diff_snapshots(before, after)
        detail = next(change["detail"] for change in result["lines"][0]["directions"][0]["changes"]
                      if change["kind"] == "stops")
        self.assertIn("C", detail["removed"])

    def test_detects_moved_stop(self):
        before = self.base()
        stops = make_route()["stops"]
        stops[1] = {"sequence": 2, "name": "B", "longitude": 121.70, "latitude": 31.40}
        after = snapshot.capture([make_route(stops=stops)])
        result = diffing.diff_snapshots(before, after)
        detail = next(change["detail"] for change in result["lines"][0]["directions"][0]["changes"]
                      if change["kind"] == "stops")
        self.assertEqual(detail["moved"][0]["name"], "B")
        self.assertGreater(detail["moved"][0]["distance"], 80)

    def test_detects_fare_and_geometry_change(self):
        before = self.base()
        after = snapshot.capture([make_route(total_price="7",
                                             polyline="121.5,31.2;121.6,31.3;121.7,31.4")])
        result = diffing.diff_snapshots(before, after)
        changes = result["lines"][0]["directions"][0]["changes"]
        kinds = {change["kind"] for change in changes}
        self.assertIn("fare", kinds)
        self.assertIn("geometry", kinds)
        fare = next(change["detail"] for change in changes if change["kind"] == "fare")
        self.assertEqual(fare["total_price"], {"before": "5", "after": "7"})

    def test_identical_data_has_no_changes(self):
        before = self.base()
        after = snapshot.capture([make_route()])
        result = diffing.diff_snapshots(before, after)
        self.assertEqual(result["summary"]["changed"], 0)
        self.assertEqual(result["lines"], [])


class LintTests(unittest.TestCase):
    def codes(self, result):
        return [issue["code"] for issue in result["issues"]]

    def test_ignores_non_monotonic_interval_by_default(self):
        """区间不单调在实际运营中很常见，默认不该报错。"""
        route = make_route()
        entry = make_entry(route, {1: "D", 2: "C"})
        result = lint.lint([route], {"directions": [entry]})
        self.assertNotIn("non_monotonic", self.codes(result))
        self.assertFalse(result["summary"]["optional_checks"]["monotonic"])

    def test_reports_non_monotonic_interval_when_enabled(self):
        route = make_route()
        entry = make_entry(route, {1: "D", 2: "C"})
        result = lint.lint([route], {"directions": [entry]}, check_monotonic=True)
        self.assertIn("non_monotonic", self.codes(result))

    def test_flags_interval_longer_than_fare_allows(self):
        """沪朱高速那类问题：第 2 站 1 元能到终点，与总票价字段矛盾。"""
        stops = [
            {"sequence": 1, "name": "A", "longitude": 121.500, "latitude": 31.20},
            {"sequence": 2, "name": "B", "longitude": 121.545, "latitude": 31.20},
            {"sequence": 3, "name": "C", "longitude": 121.900, "latitude": 31.20},
        ]
        route = make_route(stops=stops, total_price="12")
        entry = make_entry(route, {1: None, 2: "C"})
        result = lint.lint([route], {"directions": [entry]})
        conflicts = [issue for issue in result["issues"] if issue["code"] == "fare_conflict_reach"]
        self.assertTrue(conflicts)
        self.assertGreater(conflicts[0]["details"]["ratio"], 3.0)

    def test_flags_basic_price_greater_than_total(self):
        route = make_route(basic_price="3", total_price="2", fare_type="starts_at_one")
        entry = make_entry(route, {1: "B"})
        result = lint.lint([route], {"directions": [entry]})
        self.assertIn("fare_conflict_basic_gt_total", self.codes(result))

    def test_warns_when_total_price_missing(self):
        """总票价缺失时不再静默跳过里程校验，而是给警告提醒人工核对。"""
        route = make_route(total_price="", fare_type="starts_at_one")
        entry = make_entry(route, {1: "B"})
        result = lint.lint([route], {"directions": [entry]})
        issue = next(item for item in result["issues"]
                     if item["code"] == "fare_conflict_missing_total")
        self.assertEqual(issue["severity"], "warning")

    def test_flags_farthest_not_after_origin(self):
        """最远到站不晚于本站属无效标注（前端会静默当无区间）。"""
        route = make_route()
        entry = make_entry(route, {1: "D", 2: "C"})
        entry["stops"][0]["farthest_sequence"] = 1
        result = lint.lint([route], {"directions": [entry]})
        self.assertIn("farthest_not_after_origin", self.codes(result))

    def test_next_stop_only_interval_is_valid(self):
        """只能坐到下一站（最远 = 本站 + 1）是合法标注，不应报错。"""
        route = make_route()
        entry = make_entry(route, {})
        entry["stops"][0]["farthest_sequence"] = 2
        entry["stops"][0]["farthest_stop"] = "B"
        result = lint.lint([route], {"directions": [entry]})
        self.assertNotIn("farthest_not_after_origin", self.codes(result))

    def test_no_fare_conflict_when_interval_matches_fare(self):
        stops = [
            {"sequence": 1, "name": "A", "longitude": 121.50, "latitude": 31.20},
            {"sequence": 2, "name": "B", "longitude": 121.55, "latitude": 31.20},
            {"sequence": 3, "name": "C", "longitude": 121.60, "latitude": 31.20},
        ]
        route = make_route(stops=stops, total_price="3")
        entry = make_entry(route, {1: "B", 2: "C"})
        result = lint.lint([route], {"directions": [entry]})
        self.assertNotIn("fare_conflict_reach", self.codes(result))

    def test_ignores_asymmetric_reverse_interval_by_default(self):
        """两个方向走的物理路未必相同，不对称默认不算问题。"""
        forward = make_route(route_id="r1", direction="A--D")
        backward = make_route(route_id="r2", direction="D--A",
                              stops=reverse_stops(forward["stops"]))
        forward_entry = make_entry(forward, {1: "C"})
        backward_entry = make_entry(backward, {})
        result = lint.lint([forward, backward],
                           {"directions": [forward_entry, backward_entry]})
        self.assertNotIn("symmetry_mismatch", self.codes(result))
        self.assertFalse(result["summary"]["optional_checks"]["symmetry"])

    def test_reports_asymmetric_reverse_interval_when_enabled(self):
        forward = make_route(route_id="r1", direction="A--D")
        backward = make_route(route_id="r2", direction="D--A",
                              stops=reverse_stops(forward["stops"]))
        forward_entry = make_entry(forward, {1: "C"})
        backward_entry = make_entry(backward, {})
        result = lint.lint([forward, backward],
                           {"directions": [forward_entry, backward_entry]},
                           check_symmetry=True)
        self.assertIn("symmetry_mismatch", self.codes(result))

    def test_symmetric_reverse_interval_passes(self):
        forward = make_route(route_id="r1", direction="A--D")
        backward = make_route(route_id="r2", direction="D--A",
                              stops=reverse_stops(forward["stops"]))
        # 正向：A/B 1 元到 C，C 1 元到 D。
        forward_entry = make_entry(forward, {1: "C", 2: "C", 3: "D"})
        # 反向站点顺序是 D C B A：D 1 元回得到 C，C、B 1 元回得到 A。
        backward_entry = make_entry(backward, {1: "C", 2: "A", 3: "A"})
        result = lint.lint([forward, backward],
                           {"directions": [forward_entry, backward_entry]},
                           check_symmetry=True)
        self.assertNotIn("symmetry_mismatch", self.codes(result))

    def test_reports_unannotated_stops(self):
        route = make_route()
        entry = make_entry(route, {1: "B"})
        result = lint.lint([route], {"directions": [entry]})
        blanks = [issue for issue in result["issues"] if issue["code"] == "blank_stop"]
        self.assertTrue(blanks)
        self.assertIn("C", blanks[0]["details"]["blank_stops"])
        # 末站天然没有区间，不算漏标
        self.assertNotIn("D", blanks[0]["details"]["blank_stops"])

    def test_reports_direction_without_any_annotation(self):
        route = make_route()
        result = lint.lint([route], {"directions": []})
        self.assertIn("missing_direction", self.codes(result))

    def test_flags_annotation_that_no_longer_matches_route(self):
        route = make_route()
        entry = make_entry(route, {1: "B"})
        entry["stops"][0]["name"] = "旧站名"
        result = lint.lint([route], {"directions": [entry]})
        self.assertIn("stale_annotation", self.codes(result))

    def test_flags_fixed_fare_route_with_interval_annotation(self):
        route = make_route(fare_type="fixed_one", basic_price="1", total_price="1")
        entry = make_entry(route, {1: "B"})
        result = lint.lint([route], {"directions": [entry]})
        self.assertIn("fare_conflict_fixed", self.codes(result))


class MigrateTests(unittest.TestCase):
    def write_entry(self, directory, line, end_stop, rows):
        path = Path(directory) / f"{line} 方向：{end_stop}.txt"
        lines = [f"{line} 方向：{end_stop} 各站及此站1元最远到站区间"]
        for sequence, (origin, farthest) in enumerate(rows, 1):
            suffix = f" {farthest}" if farthest else ""
            lines.append(f"{sequence}.{origin}{suffix}")
        path.write_text("\ufeff" + "\n".join(lines) + "\n", encoding="utf-8")
        return path

    def test_shifts_intervals_and_leaves_new_stops_blank(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.write_entry(tmp, "测试线", "D", [("A", "B"), ("B", "C"), ("C", "D"), ("D", None)])
            new_stops = [
                {"sequence": 1, "name": "A", "longitude": 121.50, "latitude": 31.20},
                {"sequence": 2, "name": "B", "longitude": 121.55, "latitude": 31.24},
                {"sequence": 3, "name": "B2", "longitude": 121.57, "latitude": 31.26},
                {"sequence": 4, "name": "C", "longitude": 121.60, "latitude": 31.28},
                {"sequence": 5, "name": "D", "longitude": 121.65, "latitude": 31.32},
            ]
            plan = migrate.plan_migration([make_route(stops=new_stops)], Path(tmp))
            self.assertEqual(plan["summary"]["migrated_directions"], 1)
            direction = plan["directions"][0]
            self.assertEqual(direction["pending_stops"], ["B2"])
            rows = dict(direction["rows"])
            self.assertEqual(rows["A"], "B")
            self.assertEqual(rows["B"], "C")
            self.assertIsNone(rows["B2"])
            self.assertEqual(rows["C"], "D")

    def test_drops_interval_of_removed_stop(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.write_entry(tmp, "测试线", "D", [("A", "B"), ("B", "C"), ("C", "D"), ("D", None)])
            new_stops = [
                {"sequence": 1, "name": "A", "longitude": 121.50, "latitude": 31.20},
                {"sequence": 2, "name": "B", "longitude": 121.55, "latitude": 31.24},
                {"sequence": 3, "name": "D", "longitude": 121.65, "latitude": 31.32},
            ]
            plan = migrate.plan_migration([make_route(stops=new_stops)], Path(tmp))
            direction = plan["directions"][0]
            self.assertEqual(direction["dropped_stops"], ["C"])
            self.assertIn("C", direction["unresolved_farthests"][0]["old_farthest"])

    def test_unchanged_route_needs_no_migration(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.write_entry(tmp, "测试线", "D", [("A", "B"), ("B", "C"), ("C", "D"), ("D", None)])
            plan = migrate.plan_migration([make_route()], Path(tmp))
            self.assertEqual(plan["summary"]["migrated_directions"], 0)
            self.assertIn("无需迁移", plan["skipped"][0]["reason"])

    def test_migrated_file_can_be_read_back_by_entry_parser(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.write_entry(tmp, "测试线", "D", [("A", "B"), ("B", "C"), ("C", "D"), ("D", None)])
            new_stops = [
                {"sequence": 1, "name": "A", "longitude": 121.50, "latitude": 31.20},
                {"sequence": 2, "name": "B", "longitude": 121.55, "latitude": 31.24},
                {"sequence": 3, "name": "B2", "longitude": 121.57, "latitude": 31.26},
                {"sequence": 4, "name": "C", "longitude": 121.60, "latitude": 31.28},
                {"sequence": 5, "name": "D", "longitude": 121.65, "latitude": 31.32},
            ]
            plan = migrate.plan_migration([make_route(stops=new_stops)], Path(tmp))
            target = Path(tmp) / "out"
            migrate.write_migrated_files(plan, target)
            written = target / "测试线 方向：D.txt"
            line_name, end_stop, rows = migrate.parse_entry_file(written)
            self.assertEqual(line_name, "测试线")
            self.assertEqual(end_stop, "D")
            self.assertEqual(rows[1], "A B")
            self.assertEqual(rows[3], "B2")
            self.assertEqual(rows[4], "C D")


if __name__ == "__main__":
    unittest.main()
