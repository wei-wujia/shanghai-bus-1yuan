"""utils.request_amap（统一高德请求封装）的单元测试。

沿用 test_fetch_refresh 的做法：不发真实网络请求，把 requests 与
subprocess 换成 stub，只验证重试、curl 兜底、额度识别与失败语义。

运行：python -m unittest tests.test_request_amap -v
"""

import json
import subprocess
import sys
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# 本机/CI 不一定装得上 requests，先顶掉再 import，不发真实请求。
if "requests" not in sys.modules:
    _stub = types.ModuleType("requests")

    class _StubError(Exception):
        pass

    _stub.ConnectionError = _StubError
    _stub.RequestException = _StubError
    sys.modules["requests"] = _stub

import utils.request_amap as ra  # noqa: E402


def _fake_response(payload):
    def get(url, params=None, timeout=None):
        return types.SimpleNamespace(json=lambda: payload)
    return get


def _failing_get(errors):
    """依次抛出 errors 中的异常，耗尽后返回成功响应。"""
    sequence = list(errors)

    def get(url, params=None, timeout=None):
        if sequence:
            raise sequence.pop(0)
        return types.SimpleNamespace(json=lambda: {"status": "1", "info": "OK"})
    return get


class RequestAmapTest(unittest.TestCase):
    def setUp(self):
        self._saved_requests = ra.requests
        self._saved_subprocess = ra.subprocess
        self._saved_sleep = ra.time.sleep
        ra.time.sleep = lambda seconds: None

    def tearDown(self):
        ra.requests = self._saved_requests
        ra.subprocess = self._saved_subprocess
        ra.time.sleep = self._saved_sleep

    def test_ok_payload_passes_through(self):
        ra.requests = types.SimpleNamespace(get=_fake_response({"status": "1", "info": "OK"}))
        payload = ra.request_amap_json("https://example/api", {"key": "k"})
        self.assertEqual(payload["status"], "1")

    def test_quota_raises_immediately(self):
        calls = []

        def get(url, params=None, timeout=None):
            calls.append(1)
            return types.SimpleNamespace(json=lambda: {"status": "0", "info": "DAILY_QUERY_OVER_LIMIT"})

        ra.requests = types.SimpleNamespace(get=get)
        with self.assertRaises(ra.QuotaExceededError):
            ra.request_amap_json("https://example/api", {"key": "k"}, max_attempts=3)
        self.assertEqual(len(calls), 1, "额度用尽不应重试")

    def test_rate_limited_retries_then_raises(self):
        def get(url, params=None, timeout=None):
            return types.SimpleNamespace(json=lambda: {"status": "0", "info": "CUQPS_HAS_EXCEEDED_THE_LIMIT"})

        ra.requests = types.SimpleNamespace(get=get)
        with self.assertRaises(ra.AmapRequestError):
            ra.request_amap_json("https://example/api", {"key": "k"}, max_attempts=3)

    def test_network_error_falls_back_to_curl(self):
        class FakeConnectionError(Exception):
            pass

        fake_requests = types.ModuleType("requests")
        fake_requests.ConnectionError = FakeConnectionError
        fake_requests.RequestException = FakeConnectionError

        def get(url, params=None, timeout=None):
            raise FakeConnectionError("connection reset")
        fake_requests.get = get
        ra.requests = fake_requests

        completed = types.SimpleNamespace(
            stdout=json.dumps({"status": "1", "info": "OK"}).encode("utf-8"))

        def fake_run(command, check=True, capture_output=True, timeout=None):
            self.assertIn("curl.exe", command[0])
            return completed
        ra.subprocess = types.SimpleNamespace(run=fake_run)

        payload = ra.request_amap_json("https://example/api", {"key": "k"})
        self.assertEqual(payload["status"], "1")

    def test_persistent_network_error_raises_with_last_reason(self):
        class FakeConnectionError(Exception):
            pass

        def get(url, params=None, timeout=None):
            raise FakeConnectionError("connection reset")
        ra.requests = types.SimpleNamespace(get=get, ConnectionError=FakeConnectionError,
                                            RequestException=FakeConnectionError)

        def failing_run(*args, **kwargs):
            raise OSError("curl 也不可用")
        ra.subprocess = types.SimpleNamespace(run=failing_run,
                                              SubprocessError=subprocess.SubprocessError)

        with self.assertRaises(ra.AmapRequestError) as ctx:
            ra.request_amap_json("https://example/api", {"key": "k"}, max_attempts=2)
        self.assertIn("curl", str(ctx.exception))

    def test_business_failure_returns_payload_without_retry(self):
        calls = []

        def get(url, params=None, timeout=None):
            calls.append(1)
            return types.SimpleNamespace(json=lambda: {"status": "0", "info": "INVALID_PARAMS"})

        ra.requests = types.SimpleNamespace(get=get)
        payload = ra.request_amap_json("https://example/api", {"key": "k"}, max_attempts=3)
        self.assertEqual(payload["info"], "INVALID_PARAMS")
        self.assertEqual(len(calls), 1, "确定性业务失败不应重试")

    def test_retry_on_failed_keeps_retrying(self):
        calls = []

        def get(url, params=None, timeout=None):
            calls.append(1)
            if len(calls) < 3:
                return types.SimpleNamespace(json=lambda: {"status": "0", "info": "ENGINE_RESPONSE_DATA_ERROR"})
            return types.SimpleNamespace(json=lambda: {"status": "1", "info": "OK"})

        ra.requests = types.SimpleNamespace(get=get)
        payload = ra.request_amap_json("https://example/api", {"key": "k"},
                                       max_attempts=3, retry_on_failed=True)
        self.assertEqual(payload["status"], "1")
        self.assertEqual(len(calls), 3)


if __name__ == "__main__":
    unittest.main()
