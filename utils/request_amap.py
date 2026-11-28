"""高德 Web 服务请求的统一封装：超时、限流退避、网络异常退避、curl 兜底。

历史上抓取脚本的两条请求路径（lineid / linename）和 build_polyline 的
路径规划、POI 查询各自维护一套重试口径：lineid 路径对网络异常零重试、
linename 路径 curl 兜底后不再重试、build_polyline 完全没有异常捕获——
一次网络抖动就会中止整轮抓取并作废已消耗的 API 额度。这里把传输层的
规则收敛为一个函数：

- 限流（CUQPS/QPS/LIMIT 类 info）→ 按次数退避后重试；
- 网络异常（ConnectionError/Timeout/RequestException/JSON 解析失败）→
  退避后重试；连接被重置（Windows 证书吊销检查不可用）时改走系统 curl；
- 当日额度用尽（*_DAILY_QUERY_OVER_LIMIT）→ 抛 QuotaExceededError，
  调用方应立即停止整轮抓取，不要把额度耗在重试上；
- 业务性失败（参数错、key 无效等 status!=1 的确定性失败）默认不重试，
  直接把原始 payload 交还调用方判定（build_polyline 可用
  ``retry_on_failed=True`` 恢复旧行为的“失败也重试”）。

业务层语义（buslines 解析、候选匹配、票价覆盖）仍由调用方处理，
本模块只负责“把一个 URL 请求回来并拿到合法的高德 JSON”。
"""

from __future__ import annotations

import json
import subprocess
import time
from typing import Any

import requests

QUOTA_INFOS = frozenset({"USER_DAILY_QUERY_OVER_LIMIT", "DAILY_QUERY_OVER_LIMIT"})
RATE_LIMIT_WORDS = ("CUQPS", "QPS", "LIMIT")
# Windows 下 requests 可能因证书吊销检查不可用被重置连接，系统 curl 不走该路径。
CURL_COMMAND_PREFIX = ("curl.exe", "--ssl-no-revoke", "-sS", "--get")


class QuotaExceededError(RuntimeError):
    """高德当日配额已用尽，继续重试没有意义。"""


class AmapRequestError(RuntimeError):
    """重试与 curl 兜底之后仍然失败。"""


def classify_payload(payload: Any) -> tuple[str, str]:
    """把高德响应的 status/info 归类为 ok / quota_exceeded / rate_limited / failed。"""
    if not isinstance(payload, dict):
        return "failed", "响应不是 JSON 对象"
    if str(payload.get("status", "")) == "1":
        return "ok", str(payload.get("info", ""))
    info = str(payload.get("info", ""))
    if info in QUOTA_INFOS:
        return "quota_exceeded", info
    if any(word in info.upper() for word in RATE_LIMIT_WORDS):
        return "rate_limited", info
    return "failed", info


def _curl_get_json(url: str, params: dict[str, Any], timeout: float) -> Any:
    command = list(CURL_COMMAND_PREFIX) + [url]
    for key, value in params.items():
        command.extend(["--data-urlencode", f"{key}={value}"])
    completed = subprocess.run(command, check=True, capture_output=True, timeout=timeout)
    return json.loads(completed.stdout.decode("utf-8"))


def request_amap_json(
    url: str,
    params: dict[str, Any],
    *,
    timeout: float = 15,
    max_attempts: int = 3,
    retry_wait_base: float = 2.0,
    retry_on_failed: bool = False,
) -> Any:
    """请求高德接口并返回解析后的 JSON（status=="1" 或确定性失败的 payload）。

    - 限流与网络异常按 ``retry_wait_base * (尝试次数)`` 退避重试；
    - 连接被重置时改走系统 curl，curl 也失败则继续退避重试；
    - 额度用尽抛 :class:`QuotaExceededError`；
    - 所有重试耗尽抛 :class:`AmapRequestError`，消息为最后一次失败原因。
    """
    last_error = ""
    for attempt in range(max_attempts):
        payload = None
        try:
            response = requests.get(url, params=params, timeout=timeout)
            payload = response.json()
        except requests.ConnectionError:
            # Windows 证书吊销检查问题会重置连接，先走 curl 兜底，失败再退避重试。
            try:
                return _curl_get_json(url, params, timeout=max(30.0, timeout))
            except (subprocess.SubprocessError, ValueError, OSError) as exc:
                last_error = f"备用请求失败: {exc}"
        except (requests.RequestException, ValueError) as exc:
            last_error = str(exc)
        else:
            kind, info = classify_payload(payload)
            if kind == "ok":
                return payload
            if kind == "quota_exceeded":
                raise QuotaExceededError(info)
            last_error = info or kind
            # 业务性失败（参数错、key 无效等）：重试不会变好，交还调用方判定。
            # 但响应格式异常（非 JSON 对象）按可重试处理，交给退避兜底。
            if (kind == "failed" and not retry_on_failed
                    and isinstance(payload, dict)):
                return payload
        if attempt + 1 < max_attempts:
            time.sleep(retry_wait_base * (attempt + 1))
    raise AmapRequestError(last_error or "超过最大重试次数")
