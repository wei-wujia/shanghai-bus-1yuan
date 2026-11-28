"""在本机提供公交地图，并把区间录入 TXT 安全保存到 processed 目录。

写接口的安全边界：服务只绑定 127.0.0.1；/api/fare-entry 额外要求
Host 与 Origin（如有）都指向本机——前者防 DNS rebinding 把远程页面
伪装成本地源，后者防恶意网页用免预检的 text/plain 表单做跨站 CSRF——
并要求 Content-Type 为 application/json。
"""

from __future__ import annotations

import json
import os
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from build_fare_interval_data import build as build_fare_interval_data
from bus_visualization.sync_data import sync as sync_visualization_data


ROOT = Path(__file__).resolve().parent
WEB_DIR = ROOT / "bus_visualization" / "dist"
OUTPUT_DIR = ROOT / "一元起步线路区间录入" / "processed"
HOST = "127.0.0.1"
PORT = 4173
MAX_BODY = 2 * 1024 * 1024
LOCAL_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


def safe_filename(value: str) -> str:
    replacements = {"<": "＜", ">": "＞", ":": "：", '"': "＂",
                    "/": "／", "\\": "＼", "|": "｜", "?": "？", "*": "＊"}
    cleaned = "".join(replacements.get(char, char) for char in value).rstrip(" .")
    return cleaned[:180]


def is_local_host(value: str) -> bool:
    """判断 Host/Origin 里的主机名是否指向本机（忽略端口与 IPv6 方括号）。"""
    host = (value or "").strip().lower()
    if not host:
        return False
    if host.startswith("["):  # [::1]:4173
        host = host[1:].split("]", 1)[0]
    elif host.count(":") == 1:  # 127.0.0.1:4173 / localhost:4173
        host = host.rsplit(":", 1)[0]
    return host in LOCAL_HOSTS


class BusToolHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:  # noqa: N802 - http.server API
        if self.path != "/api/fare-entry":
            self.send_json(404, {"ok": False, "error": "接口不存在"})
            return
        # 写接口只接受本机来源的 JSON 提交（校验放在读 body 之前，尽早拒绝）。
        if not is_local_host(self.headers.get("Host", "")):
            self.send_json(403, {"ok": False, "error": "拒绝非本机 Host 的写请求"})
            return
        origin = self.headers.get("Origin", "")
        if origin:
            try:
                origin_host = urlsplit(origin).hostname or ""
            except ValueError:
                origin_host = ""
            if not is_local_host(origin_host):
                self.send_json(403, {"ok": False, "error": "拒绝跨站写请求（Origin 非本机）"})
                return
        if (self.headers.get("Content-Type") or "").split(";")[0].strip().lower() != "application/json":
            self.send_json(415, {"ok": False, "error": "Content-Type 必须是 application/json"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > MAX_BODY:
                raise ValueError("提交内容大小不合法")
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            line_name = str(payload.get("line_name", "")).strip()
            end_stop = str(payload.get("end_stop", "")).strip()
            content = str(payload.get("content", ""))
            if not line_name or not end_stop or not content:
                raise ValueError("线路、方向或内容为空")
            if "\x00" in content:
                raise ValueError("内容包含非法字符")

            OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
            filename = safe_filename(f"{line_name} 方向：{end_stop}.txt")
            target = (OUTPUT_DIR / filename).resolve()
            if target.parent != OUTPUT_DIR.resolve():
                raise ValueError("文件名不安全")
            temporary = target.with_suffix(target.suffix + ".tmp")
            temporary.write_text(content, encoding="utf-8-sig", newline="\n")
            os.replace(temporary, target)
            # 录入文件已落盘；重建失败只影响派生数据，不能反过来报“保存失败”。
            rebuild_error = ""
            try:
                build_fare_interval_data()
                sync_visualization_data()
            except Exception as exc:  # noqa: BLE001 - 重建失败也要把保存结果告诉页面
                rebuild_error = f"{type(exc).__name__}: {exc}"
            result = {"ok": True, "filename": filename}
            if rebuild_error:
                result["rebuild_error"] = rebuild_error
            self.send_json(200, result)
        except (ValueError, json.JSONDecodeError) as exc:
            self.send_json(400, {"ok": False, "error": str(exc)})
        except OSError as exc:
            self.send_json(500, {"ok": False, "error": f"保存失败：{exc}"})
        except Exception as exc:  # noqa: BLE001 - 兜底：保证页面总能收到 JSON 响应
            self.send_json(500, {"ok": False, "error": f"服务器内部错误：{type(exc).__name__}: {exc}"})


def main() -> None:
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    try:
        server = ThreadingHTTPServer((HOST, PORT), BusToolHandler)
    except OSError as error:
        raise SystemExit(f"端口 {PORT} 被占用（{error}）。可能公交工具已在运行：http://{HOST}:{PORT}/")
    print(f"公交工具已启动：http://{HOST}:{PORT}/")
    print(f"录入文件保存到：{OUTPUT_DIR}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
