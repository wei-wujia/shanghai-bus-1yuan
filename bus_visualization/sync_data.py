"""将当前 processed 线路及人工票价区间数据复制到静态可视化应用。

复制完成后默认会顺带刷新地图前端用的轻量索引（`dist/data/map/`）。索引由
`tools/build_map_index.py` 生成，前端首屏只加载它而不是 9.2MB 的完整 JSON；
若索引与源数据不一致，页面会回退到完整数据（能跑，但首屏明显变慢），
所以同步数据后必须让索引跟上。

已撤销线路由 build_map_index.EXCLUDED_LINES 统一登记：原始数据不删，但复制到
dist 的完整线路数据和地图索引都会剔除它们，回退路径也不会再显示这些线路。
"""
from pathlib import Path
import argparse
import importlib.util
import json
import shutil
import sys
import traceback

ROOT = Path(__file__).resolve().parent
PROCESSED_DIR = ROOT.parent / "data" / "processed"
TARGET_DIR = ROOT / "dist" / "data"
INDEX_SCRIPT = ROOT.parent / "tools" / "build_map_index.py"
FILENAMES = (
    "eligible_routes.json",
    "fare_intervals.json",
    "unannotated_fare_routes.json",
    "fare_interval_review.json",
)

_index_module = None


def set_paths(processed_dir=None, target_dir=None):
    """覆盖默认路径；CI 归档历史版本时，源与目标都在归档目录里。"""
    global PROCESSED_DIR, TARGET_DIR
    if processed_dir is not None:
        PROCESSED_DIR = Path(processed_dir)
    if target_dir is not None:
        TARGET_DIR = Path(target_dir)
    load_index_module().set_paths(
        source=PROCESSED_DIR / "eligible_routes.json",
        dist_data=TARGET_DIR,
    )


def load_index_module():
    """加载 build_map_index.py，复用其中的撤销清单与过滤口径。"""
    global _index_module
    if _index_module is None:
        spec = importlib.util.spec_from_file_location("build_map_index", INDEX_SCRIPT)
        if spec is None or spec.loader is None:
            raise RuntimeError(f"无法加载索引生成脚本：{INDEX_SCRIPT}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _index_module = module
    return _index_module


def sync(build_index: bool = True, force: bool = False) -> list[Path]:
    copied: list[Path] = []
    TARGET_DIR.mkdir(parents=True, exist_ok=True)
    for filename in FILENAMES:
        source = PROCESSED_DIR / filename
        if not source.exists():
            if filename == "eligible_routes.json":
                raise FileNotFoundError(f"未找到数据文件: {source}")
            continue
        target = TARGET_DIR / filename
        if filename == "eligible_routes.json":
            # 回退路径与录入页也读这份文件：只在这里剔除撤销线路，
            # data/processed/ 下的源文件保持全量不动。
            with source.open(encoding="utf-8") as handle:
                routes = json.load(handle)
            routes = load_index_module().filter_map_routes(routes)
            with target.open("w", encoding="utf-8", newline="\n") as handle:
                json.dump(routes, handle, ensure_ascii=False, indent=2)
                handle.write("\n")
        else:
            shutil.copy2(source, target)
        copied.append(target)
    if build_index:
        build_map_index(force=force)
    return copied


def build_map_index(force: bool = False) -> bool:
    """调用 tools/build_map_index.py 刷新地图索引。

    返回 True 表示索引已是最新或已成功重建；返回 False 表示生成失败（已打印原因）。
    这里不抛出异常：索引只是性能优化，复制数据本身仍然有效，调用方可以自行决定
    是否把失败当成致命错误（`main` 的 --strict-index 就是这么用的）。
    """
    if not INDEX_SCRIPT.exists():
        print(f"! 未找到索引生成脚本：{INDEX_SCRIPT}")
        return False
    try:
        load_index_module().build(force=force)
        return True
    except SystemExit as error:  # 脚本内部用 SystemExit 报数据缺失
        print(f"! 地图索引未更新：{error}")
        return False
    except Exception:  # noqa: BLE001 - 索引失败不应中断数据同步
        print("! 地图索引生成失败，前端将回退到完整数据（首屏会明显变慢）：")
        traceback.print_exc(limit=2)
        return False


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="同步数据并刷新地图索引")
    parser.add_argument("--no-index", action="store_true",
                        help="只复制数据，不刷新地图索引")
    parser.add_argument("--force-index", action="store_true",
                        help="无论源数据是否变化都重建索引")
    parser.add_argument("--strict-index", action="store_true",
                        help="索引生成失败时以非零状态退出（CI 用）")
    parser.add_argument("--processed-dir", type=Path, default=None,
                        help="覆盖源数据目录（默认 data/processed；归档历史版本时用）")
    parser.add_argument("--target-dir", type=Path, default=None,
                        help="覆盖输出目录（默认 dist/data 的上级；归档历史版本时用）")
    args = parser.parse_args(argv)
    if args.processed_dir or args.target_dir:
        set_paths(processed_dir=args.processed_dir, target_dir=args.target_dir)

    # 先只做复制，索引单独调用，便于按 --strict-index 决定退出码。
    for path in sync(build_index=False):
        print(f"已同步: {path}")

    if args.no_index:
        print("已跳过地图索引刷新（--no-index）")
        return 0

    if not build_map_index(force=args.force_index):
        if args.strict_index:
            print("地图索引生成失败，且指定了 --strict-index，终止。", file=sys.stderr)
            return 1
        print("提示：索引未更新，前端仍可加载但会回退到完整数据。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
