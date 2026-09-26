"""在本机提供公交地图，并把区间录入 TXT 安全保存到 processed 目录。"""

from __future__ import annotations

import json
import os
import re
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from build_fare_interval_data import build as build_fare_interval_data
from bus_visualization.sync_data import sync as sync_visualization_data


ROOT = Path(__file__).resolve().parent
WEB_DIR = ROOT / "bus_visualization" / "dist"
OUTPUT_DIR = ROOT / "一元起步线路区间录入" / "processed"
HOST = "127.0.0.1"
PORT = 4173
MAX_BODY = 2 * 1024 * 1024


def safe_filename(value: str) -> str:
    replacements = {"<": "＜", ">": "＞", ":": "：", '"': "＂",
                    "/": "／", "\\": "＼", "|": "｜", "?": "？", "*": "＊"}
    cleaned = "".join(replacements.get(char, char) for char in value).rstrip(" .")
    return cleaned[:180]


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
            # 每次完成人工录入后立即重建地图区间数据，不需手动执行同步。
            build_fare_interval_data()
            sync_visualization_data()
            self.send_json(200, {"ok": True, "filename": filename})
        except (ValueError, json.JSONDecodeError) as exc:
            self.send_json(400, {"ok": False, "error": str(exc)})
        except OSError as exc:
            self.send_json(500, {"ok": False, "error": f"保存失败：{exc}"})


def main() -> None:
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer((HOST, PORT), BusToolHandler)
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
