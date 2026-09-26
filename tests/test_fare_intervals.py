import unittest
from pathlib import Path

from build_fare_interval_data import build_entry, contiguous_runs


class FareIntervalTests(unittest.TestCase):
    def route(self):
        return {
            "source_line_name": "测试线",
            "amap_line_id": "route-1",
            "direction": "A--D",
            "start_stop": "A",
            "end_stop": "D",
            "stops": [
                {"name": "A"}, {"name": "B"}, {"name": "C"}, {"name": "D"},
            ],
        }

    def test_builds_visible_runs_and_keeps_blank_origins(self):
        entry = build_entry(
            self.route(),
            {1: "A B", 2: "B", 3: "C D", 4: "D"},
            Path("测试.txt"),
        )
        self.assertEqual(entry["visible_runs"], [
            {"from_sequence": 1, "to_sequence": 2},
            {"from_sequence": 3, "to_sequence": 4},
        ])
        self.assertEqual(entry["visible_stop_sequences"], [1, 2, 3, 4])
        self.assertIsNone(entry["stops"][1]["farthest_sequence"])

    def test_rejects_destination_that_is_not_later_in_direction(self):
        with self.assertRaisesRegex(ValueError, "无法在后续站点中匹配"):
            build_entry(
                self.route(),
                {1: "A", 2: "B A", 3: "C", 4: "D"},
                Path("测试.txt"),
            )

    def test_contiguous_segments_become_stop_ranges(self):
        self.assertEqual(contiguous_runs({1, 2, 4}), [
            {"from_sequence": 2, "to_sequence": 4},
            {"from_sequence": 5, "to_sequence": 6},
        ])


if __name__ == "__main__":
    unittest.main()
