"""将当前 processed 线路及人工票价区间数据复制到静态可视化应用。"""
from pathlib import Path
import shutil

ROOT = Path(__file__).resolve().parent
PROCESSED_DIR = ROOT.parent / "data" / "processed"
TARGET_DIR = ROOT / "dist" / "data"
FILENAMES = (
    "eligible_routes.json",
    "fare_intervals.json",
    "unannotated_fare_routes.json",
    "fare_interval_review.json",
)


def sync() -> list[Path]:
    copied: list[Path] = []
    TARGET_DIR.mkdir(parents=True, exist_ok=True)
    for filename in FILENAMES:
        source = PROCESSED_DIR / filename
        if not source.exists():
            if filename == "eligible_routes.json":
                raise FileNotFoundError(f"未找到数据文件: {source}")
            continue
        target = TARGET_DIR / filename
        shutil.copy2(source, target)
        copied.append(target)
    return copied


if __name__ == "__main__":
    for path in sync():
        print(f"已同步: {path}")
