import unittest
from utils.amap_api import (choose_candidates, fare_type, is_eligible_price, line_key,
                            price_category, response_route_label, safe_line_filename,
                            serialize_route, validate_route)


def route(name, citycode="021", price="1", location="121.47,31.23", basic_price=""):
    return {"id": name, "name": name + "(甲--乙)", "citycode": citycode,
            "start_stop": "甲", "end_stop": "乙", "basic_price": basic_price, "total_price": price,
            "polylines": "121.5,31.2;121.6,31.3",
            "busstops": [{"id": "s1", "name": "甲", "location": location}]}


class AmapApiTests(unittest.TestCase):
    def test_normalizes_variants(self):
        self.assertEqual(line_key("1006路(环线)"), "1006路")
        self.assertEqual(line_key("1026路环线"), "1026路")
        self.assertEqual(line_key("高峰线1028路"), "1028路")
        self.assertEqual(line_key("01线"), "01路")

    def test_rejects_prefixed_false_matches(self):
        status, selected, _ = choose_candidates("100路", [route("100路"), route("昆山100路"), route("浦东100路")])
        self.assertEqual(status, "matched")
        self.assertEqual([item["id"] for item in selected], ["100路"])

    def test_keeps_requested_prefix(self):
        status, selected, _ = choose_candidates("浦东100路", [route("100路"), route("浦东100路")])
        self.assertEqual(status, "matched")
        self.assertEqual(selected[0]["id"], "浦东100路")

    def test_multiple_labels_are_ambiguous(self):
        status, _, _ = choose_candidates("01路", [route("01路"), route("01线")])
        self.assertEqual(status, "ambiguous")

    def test_price_and_coordinate_validation(self):
        self.assertEqual(price_category(route("01路", price="1")), "one_yuan")
        self.assertEqual(price_category(route("01路", price="0")), "zero_price")
        self.assertTrue(is_eligible_price(route("01路", price="1")))
        self.assertTrue(is_eligible_price(route("01路", price="0")))
        self.assertFalse(is_eligible_price(route("01路", price="2")))
        variable = route("郊区线", price="6", basic_price="1")
        self.assertTrue(is_eligible_price(variable))
        self.assertEqual(fare_type(variable), "starts_at_one")
        self.assertEqual(fare_type(route("01路", price="1", basic_price="1")), "fixed_one")
        self.assertFalse(validate_route(route("01路")))
        self.assertFalse(validate_route(route("01路", location="116.4,39.9")))
        self.assertTrue(validate_route(route("01路", location="181,31")))

    def test_validate_route_requires_polyline_and_price_sanity(self):
        bare = route("01路")
        bare.pop("polylines")
        self.assertIn("缺少线路走向", "".join(validate_route(bare)))
        clean = route("01路")
        clean["polylines"] = "121.5,31.2;121.6,31.3"
        clean["basic_price"] = "1"
        clean["total_price"] = "2"
        self.assertEqual(validate_route(clean), [])
        inverted = route("01路")
        inverted["polylines"] = "121.5,31.2;121.6,31.3"
        inverted["basic_price"] = "3"
        inverted["total_price"] = "2"
        self.assertTrue(any("起步价" in error and "总票价" in error for error in validate_route(inverted)))
        free = route("01路")
        free["polylines"] = "121.5,31.2;121.6,31.3"
        free["basic_price"] = "1"
        free["total_price"] = "0"
        self.assertEqual(validate_route(free), [])
        bad_price = route("01路")
        bad_price["polylines"] = "121.5,31.2;121.6,31.3"
        bad_price["total_price"] = "abc"
        self.assertTrue(any("不是数字" in error for error in validate_route(bad_price)))

    def test_empty_result_is_not_found(self):
        status, selected, _ = choose_candidates("不存在路", [])
        self.assertEqual(status, "not_found")
        self.assertEqual(selected, [])

    def test_windows_unsafe_line_name_is_safe_filename(self):
        self.assertEqual(safe_line_filename("1845路(15:00后)"), "1845路(15：00后)")
        self.assertEqual(safe_line_filename("1675路/乐兴线"), "1675路／乐兴线")

    def test_response_label_keeps_service_time_annotation(self):
        item = route("1845路(15:00后)")
        self.assertEqual(response_route_label(item), "1845路(15:00后)")
        status, selected, _ = choose_candidates("1845路(15:00后)", [item])
        self.assertEqual(status, "matched")
        self.assertEqual(len(selected), 1)

    def test_serialized_route_keeps_road_polyline(self):
        item = route("1845路")
        item["polyline"] = "121.1,31.1;121.2,31.2"
        serialized = serialize_route("1845路", item, "raw.json")
        self.assertEqual(serialized["polyline"], item["polyline"])

    def test_confirmed_price_override_is_traceable(self):
        item = route("松莘线B线(辰花路区间)", price="0", basic_price="1")
        serialized = serialize_route("松莘线B线(辰花路区间)", item, "raw.json")
        self.assertEqual(serialized["basic_price"], "1")
        self.assertEqual(serialized["total_price"], "5")
        self.assertEqual(serialized["original_total_price"], "0")
        self.assertEqual(serialized["fare_type"], "starts_at_one")

    def test_fixed_one_price_override_is_traceable(self):
        item = route("祝桥2路区间", price="2", basic_price="2")
        serialized = serialize_route("祝桥2路区间", item, "raw.json")
        self.assertTrue(is_eligible_price(item, "祝桥2路区间"))
        self.assertEqual(serialized["basic_price"], "1")
        self.assertEqual(serialized["total_price"], "1")
        self.assertEqual(serialized["original_basic_price"], "2")
        self.assertEqual(serialized["original_total_price"], "2")
        self.assertEqual(serialized["fare_type"], "fixed_one")

    def test_direction_specific_price_override_does_not_change_other_direction(self):
        wrong_direction = route("青村2线", price="2", basic_price="2")
        wrong_direction["id"] = "310100015848"
        serialized = serialize_route("青村2线", wrong_direction, "raw.json")
        self.assertTrue(is_eligible_price(wrong_direction, "青村2线"))
        self.assertEqual(serialized["basic_price"], "1")
        self.assertEqual(serialized["total_price"], "1")
        self.assertEqual(serialized["original_basic_price"], "2")
        self.assertEqual(serialized["original_total_price"], "2")
        self.assertEqual(serialized["fare_type"], "fixed_one")

        other_direction = route("青村2线", price="2", basic_price="2")
        other_direction["id"] = "different-id"
        self.assertFalse(is_eligible_price(other_direction, "青村2线"))


if __name__ == "__main__":
    unittest.main()
