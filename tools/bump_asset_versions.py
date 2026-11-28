"""把 dist 页面里本地静态资源的 ?v= 版本号同步为文件内容指纹。

index.html / fare-editor.html 里的 ?v= 此前靠手工维护，已经两次因漏改导致
回访浏览器沿用旧脚本。这里改为内容指纹（sha256 前 10 位）：文件没变则指纹
不变、URL 不变、HTTP 缓存照常命中；文件一变指纹自动变化，彻底消除
"改了 JS 忘了 bump"这类事故。CDN 与浏览器都把带查询串的 URL 视为独立资源，
因此部署后无需任何失效操作。

用法：
    python tools/bump_asset_versions.py          # 就地更新 index.html / fare-editor.html
    python tools/bump_asset_versions.py --check  # 只校验不同步即非零退出（CI/测试前置用）
"""

from __future__ import annotations

import argparse
import hashlib
import re
import sys
from pathlib import Path

DIST = Path(__file__).resolve().parent.parent / "bus_visualization" / "dist"
PAGES = ("index.html", "fare-editor.html")
# 本地资源引用：<script src="./xxx.js?v=..."> 或 <link href="./xxx.css?v=...">
# （unpkg 等外部 CDN 引用不带 ./ 前缀，天然不在处理范围）。
REF_RE = re.compile(r'(src|href)="(\./[A-Za-z0-9_./-]+\.(?:js|css))\?v=([^"]+)"')


def fingerprint(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()[:10]


def main() -> int:
    parser = argparse.ArgumentParser(description="同步本地静态资源的 ?v= 版本号到内容指纹")
    parser.add_argument("--check", action="store_true", help="只校验不同步即非零退出，不写回")
    args = parser.parse_args()

    stale: list[str] = []
    missing: list[str] = []
    for page in PAGES:
        page_path = DIST / page
        if not page_path.exists():
            continue
        html = page_path.read_bytes().decode("utf-8")  # 按 bytes 读，保留原行尾

        def replace(match: re.Match[str]) -> str:
            attribute, url, current = match.group(1), match.group(2), match.group(3)
            asset = DIST / url[2:]
            if not asset.exists():
                missing.append(f"{page}: {url}")
                return match.group(0)
            expected = fingerprint(asset)
            if current == expected:
                return match.group(0)
            stale.append(f"{page}: {url} ?v={current} -> ?v={expected}")
            return f'{attribute}="{url}?v={expected}"'

        updated = REF_RE.sub(replace, html)
        if updated != html and not args.check:
            page_path.write_bytes(updated.encode("utf-8"))

    for line in stale:
        print(line)
    for line in missing:
        print(f"! 引用的资源不存在：{line}", file=sys.stderr)
    if args.check:
        if stale or missing:
            print(f"版本号不同步：{len(stale)} 处待更新，{len(missing)} 处引用缺失", file=sys.stderr)
            return 1
        print("所有本地资源版本号与内容指纹一致")
        return 0
    print(f"完成：更新 {len(stale)} 处，缺失 {len(missing)} 处" if not missing else "完成（有缺失引用，见上）")
    return 0 if not missing else 1


if __name__ == "__main__":
    raise SystemExit(main())
