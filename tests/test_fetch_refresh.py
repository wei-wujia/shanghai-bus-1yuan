"""抓取脚本「强制重抓 + 覆盖保护」逻辑的单元测试。

抓取脚本依赖 requests，本机/CI 不一定装得上，所以这里用 stub 顶掉网络层，
只测纯逻辑：指纹比对、比对后合入、失败时不丢旧数据。

运行：python -m unittest tests.test_fetch_refresh -v
"""

import json
import shutil
import sys
import tempfile
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# 顶掉 requests，只为能 import 抓取脚本，不发起任何真实请求。
if "requests" not in sys.modules:
    stub = types.ModuleType("requests")

    class _StubError(Exception):
        pass

    stub.ConnectionError = _StubError
    stub.RequestException = _StubError
    stub.get = lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("测试中不应发起网络请求"))
    sys.modules["requests"] = stub

import fetch_bus_detail_amap as fetch  # noqa: E402


def make_payload(stops, total_price="2", polyline="121.5,31.2;121.6,31.3"):
    """造一份高德原始响应。"""
    return [{
        "id": "900000001",
        "name": "测试线(A--D)",
        "citycode": "310000",
        "start_stop": stops[0],
        "end_stop": stops[-1],
        "basic_price": "1",
        "total_price": total_price,
        "busstops": [
            {"id": str(index), "name": name, "location": "121.5,31.2"}
            for index, name in enumerate(stops, 1)
        ],
        "polylines": polyline,
    }]


class RefreshTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="fetch-refresh-"))
        self.raw_dir = self.tmp / "raw"
        self.raw_dir.mkdir(parents=True)
        # 临时把模块级路径指向测试目录，跑完恢复。
        self._saved = (fetch.RAW_DIR, fetch.REFRESH_DIR, fetch.REFRESH_BACKUP_DIR)
        fetch.RAW_DIR = self.raw_dir
        fetch.REFRESH_DIR = self.raw_dir / "_next"
        fetch.REFRESH_BACKUP_DIR = self.raw_dir / "_backup"

    def tearDown(self):
        fetch.RAW_DIR, fetch.REFRESH_DIR, fetch.REFRESH_BACKUP_DIR = self._saved
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write_raw(self, line_name, payload):
        path = self.raw_dir / f"{fetch.safe_line_filename(line_name)}.json"
        fetch.atomic_write_json(path, payload)
        return path


class SignatureTests(RefreshTestBase):
    def test_identical_payload_has_same_signature(self):
        a = make_payload(["A", "B", "C"])
        b = make_payload(["A", "B", "C"])
        self.assertEqual(fetch.raw_signature(a), fetch.raw_signature(b))

    def test_changed_stops_changes_signature(self):
        a = make_payload(["A", "B", "C"])
        b = make_payload(["A", "B2", "C"])
        self.assertNotEqual(fetch.raw_signature(a), fetch.raw_signature(b))

    def test_changed_fare_changes_signature(self):
        a = make_payload(["A", "B"], total_price="2")
        b = make_payload(["A", "B"], total_price="3")
        self.assertNotEqual(fetch.raw_signature(a), fetch.raw_signature(b))

    def test_changed_geometry_changes_signature(self):
        a = make_payload(["A", "B"], polyline="121.5,31.2;121.6,31.3")
        b = make_payload(["A", "B"], polyline="121.5,31.2;121.7,31.4")
        self.assertNotEqual(fetch.raw_signature(a), fetch.raw_signature(b))

    def test_unrelated_fields_do_not_change_signature(self):
        """高德调整无关字段不该被当成改线。"""
        a = make_payload(["A", "B"])
        b = make_payload(["A", "B"])
        b[0]["extension_field"] = "something"
        self.assertEqual(fetch.raw_signature(a), fetch.raw_signature(b))


class InterpretResponseTests(RefreshTestBase):
    def test_fare_override_by_id_rewrites_candidate_prices(self):
        """票价注册表的 ID 层（FARE_OVERRIDES_BY_ID）在 interpret 层从源头改写。"""
        payload = make_payload(["A", "B"])
        payload[0]["id"] = "900000155490"
        payload[0]["basic_price"] = "1"
        payload[0]["total_price"] = "9"
        status, candidates, _ = fetch.interpret_amap_response({"status": "1", "buslines": payload})
        self.assertEqual(status, "ok")
        self.assertEqual((candidates[0]["basic_price"], candidates[0]["total_price"]), ("1", "3"))

    def test_quota_and_rate_limit_classification(self):
        quota = fetch.interpret_amap_response({"status": "0", "info": "DAILY_QUERY_OVER_LIMIT"})
        self.assertEqual(quota[0], "quota_exceeded")
        limited = fetch.interpret_amap_response({"status": "0", "info": "CUQPS_HAS_EXCEEDED_THE_LIMIT"})
        self.assertEqual(limited[0], "rate_limited")
        failed = fetch.interpret_amap_response({"status": "0", "info": "INVALID_PARAMS"})
        self.assertEqual(failed[0], "failed")


class MergeRefreshedTests(RefreshTestBase):
    def test_unchanged_line_is_not_overwritten(self):
        path = self.write_raw("测试线", make_payload(["A", "B", "C"]))
        before = path.read_bytes()
        index, summary = fetch.merge_refreshed(
            ["测试线"], {"测试线": path}, {"测试线": make_payload(["A", "B", "C"])}, {})
        self.assertEqual(summary["changed"], [])
        self.assertEqual(summary["unchanged"], ["测试线"])
        self.assertEqual(path.read_bytes(), before)

    def test_changed_line_is_overwritten_and_backed_up(self):
        path = self.write_raw("测试线", make_payload(["A", "B", "C"]))
        _, summary = fetch.merge_refreshed(
            ["测试线"], {"测试线": path}, {"测试线": make_payload(["A", "B2", "C"])}, {})
        self.assertEqual(len(summary["changed"]), 1)
        names = [stop["name"]
                 for stop in json.loads(path.read_text(encoding="utf-8"))[0]["busstops"]]
        self.assertEqual(names, ["A", "B2", "C"])
        backup = fetch.REFRESH_BACKUP_DIR / "测试线.json"
        self.assertTrue(backup.exists())
        old_names = [stop["name"]
                     for stop in json.loads(backup.read_text(encoding="utf-8"))[0]["busstops"]]
        self.assertEqual(old_names, ["A", "B", "C"])

    def test_new_line_is_written_out(self):
        index, summary = fetch.merge_refreshed(
            ["新线路"], {}, {"新线路": make_payload(["X", "Y"])}, {})
        self.assertEqual(summary["changed"][0]["reason"], "新增线路")
        self.assertTrue((self.raw_dir / "新线路.json").exists())
        self.assertIn("新线路", index)

    def test_failed_refresh_keeps_old_data(self):
        """重抓失败的线路不在 refreshed 里，旧数据必须原封不动。"""
        path = self.write_raw("测试线", make_payload(["A", "B", "C"]))
        before = path.read_bytes()
        index, summary = fetch.merge_refreshed(["测试线"], {"测试线": path}, {}, {})
        self.assertEqual(summary["refreshed"], 0)
        self.assertEqual(path.read_bytes(), before)
        self.assertIn("测试线", index)

    def test_next_directory_is_cleaned_up(self):
        fetch.REFRESH_DIR.mkdir(parents=True, exist_ok=True)
        stale = fetch.REFRESH_DIR / "残留.json"
        stale.write_text("{}", encoding="utf-8")
        self.write_raw("测试线", make_payload(["A", "B"]))
        fetch.merge_refreshed(["测试线"], {"测试线": self.raw_dir / "测试线.json"},
                               {"测试线": make_payload(["A", "B"])}, {})
        self.assertFalse(fetch.REFRESH_DIR.exists())


class LinesFileTests(RefreshTestBase):
    def test_reads_lines_and_ignores_comments(self):
        path = self.tmp / "lines.txt"
        path.write_text("# 注释\n申川专线\n\n1210路\n申川专线\n", encoding="utf-8")
        self.assertEqual(fetch.read_lines_file(path), ["申川专线", "1210路"])

    def test_reads_utf8_bom(self):
        path = self.tmp / "lines.txt"
        path.write_bytes("﻿申川专线\n".encode("utf-8"))
        self.assertEqual(fetch.read_lines_file(path), ["申川专线"])


class ExistingRawIndexTests(RefreshTestBase):
    def test_skips_next_and_backup_directories(self):
        """_next 与 _backup 里的文件不能被当成生效数据。"""
        self.write_raw("测试线", make_payload(["A", "B"]))
        fetch.REFRESH_DIR.mkdir(parents=True, exist_ok=True)
        (fetch.REFRESH_DIR / "测试线.json").write_text("{}", encoding="utf-8")
        fetch.REFRESH_BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        (fetch.REFRESH_BACKUP_DIR / "备份线.json").write_text("{}", encoding="utf-8")
        index = fetch.existing_raw_index(["测试线", "备份线"])
        self.assertIn("测试线", index)
        self.assertNotIn("备份线", index)
        # _next 里同名文件不应抢走 raw 的索引
        self.assertEqual(index["测试线"].parent, self.raw_dir)


if __name__ == "__main__":
    unittest.main()
