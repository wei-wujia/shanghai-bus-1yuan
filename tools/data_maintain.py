#!/usr/bin/env python
"""数据维护统一入口：改线监测、标注一致性校验、1 元区间自动迁移。

    python tools/data_maintain.py snapshot          # 把当前数据存成基线快照
    python tools/data_maintain.py changes           # 与基线对比，生成变更清单
    python tools/data_maintain.py lint              # 校验 1 元区间标注
    python tools/data_maintain.py migrate           # 把旧标注迁移到新站序
    python tools/data_maintain.py check             # 变更 + 校验一起跑（CI 用）

产物：
    data/processed/route_changes.json      本次变更清单（机器可读）
    data/processed/annotation_issues.json  标注校验结果（机器可读）
    data/processed/migration_plan.json     区间迁移方案（机器可读）
    reports/*.md                           同样内容的 Markdown 版本
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import time
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

from datamaint import diffing, lint as lint_module, migrate as migrate_module  # noqa: E402
from datamaint import report as report_module  # noqa: E402
from datamaint import snapshot as snapshot_module  # noqa: E402
from datamaint.common import (  # noqa: E402
    BASELINE_SNAPSHOT,
    ENTRY_DIR,
    FARE_INTERVALS_FILE,
    MIGRATED_DIR,
    PROCESSED_DIR,
    REPORTS_DIR,
    ROUTES_FILE,
    load_json,
    relative,
    write_json,
    write_text,
)

CHANGES_JSON = PROCESSED_DIR / "route_changes.json"
ISSUES_JSON = PROCESSED_DIR / "annotation_issues.json"
MIGRATION_JSON = PROCESSED_DIR / "migration_plan.json"


def load_routes(path: Path) -> list[dict]:
    payload = load_json(path)
    if not isinstance(payload, list):
        raise SystemExit(f"未找到线路数据或格式不正确：{path}")
    return payload


def _routes_from_git(ref: str, path: Path) -> list[dict]:
    """从 git 历史里取某一版的线路数据，用来重建丢失的基线快照。"""
    import subprocess

    target = relative(path)
    completed = subprocess.run(["git", "show", f"{ref}:{target}"],
                               capture_output=True)
    if completed.returncode != 0:
        message = completed.stderr.decode("utf-8", "replace").strip()
        raise SystemExit(f"无法从 git 读取 {ref}:{target}：{message}")
    try:
        payload = json.loads(completed.stdout.decode("utf-8"))
    except (UnicodeError, json.JSONDecodeError) as exc:
        raise SystemExit(f"git 里的 {ref}:{target} 不是合法 JSON：{exc}")
    if not isinstance(payload, list):
        raise SystemExit(f"git 里的 {ref}:{target} 不是线路数据列表")
    return payload


def _write_outputs(json_path: Path, markdown_path: Path, payload: dict, markdown: str) -> None:
    # 覆盖前先把上一份报告归档，方便回看历次变更。
    if markdown_path.exists():
        archive_dir = markdown_path.parent / "history"
        archive_dir.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        shutil.copy2(markdown_path, archive_dir / f"{stamp}-{markdown_path.name}")
    write_json(json_path, payload)
    write_text(markdown_path, markdown)
    print(f"已写入: {relative(json_path)}")
    print(f"已写入: {relative(markdown_path)}")


def command_snapshot(args: argparse.Namespace) -> int:
    if args.from_git:
        routes = _routes_from_git(args.from_git, args.routes)
        source = f"git:{args.from_git}:{relative(args.routes)}"
    else:
        routes = load_routes(args.routes)
        source = relative(args.routes)
    snap = snapshot_module.capture(routes, source=source)
    snapshot_module.write_snapshot(snap, args.baseline)
    print(f"基线快照已写入 {relative(args.baseline)}"
          f"（{snap['route_count']} 个方向，记录于 {snap['captured_at']}）")
    return 0


def command_changes(args: argparse.Namespace) -> int:
    if args.from_git:
        baseline = snapshot_module.capture(_routes_from_git(args.from_git, args.routes),
                                          source=f"git:{args.from_git}:{relative(args.routes)}")
    else:
        baseline = snapshot_module.read_snapshot(args.baseline)
        if baseline is None:
            print(f"未找到可用的基线快照：{relative(args.baseline)}\n"
                  f"请先运行：python tools/data_maintain.py snapshot", file=sys.stderr)
            return 1
    current = snapshot_module.capture(load_routes(args.routes), source=relative(args.routes))
    result = diffing.diff_snapshots(baseline, current)
    _write_outputs(CHANGES_JSON, args.out_dir / "变更清单.md", result,
                   report_module.render_changes(result))
    summary = result["summary"]
    print(f"新增 {summary['added']} / 消失 {summary['removed']} / 变更 {summary['changed']}"
          f"（涉及 {summary['changed_lines']} 条线路，"
          f"{summary['needs_annotation_review']} 个方向需要复核区间标注）")
    return 0


def command_lint(args: argparse.Namespace) -> int:
    routes = load_routes(args.routes)
    annotations = load_json(args.fare_intervals, {})
    review = load_json(args.review_file, {}) or {}
    result = lint_module.lint(routes, annotations,
                              review_items=list(review.get("items") or []),
                              check_symmetry=args.check_symmetry,
                              check_monotonic=args.check_monotonic)
    _write_outputs(ISSUES_JSON, args.out_dir / "标注校验.md", result,
                   report_module.render_lint(result))
    summary = result["summary"]
    print(f"错误 {summary['errors']} / 警告 {summary['warnings']} / 提示 {summary['infos']}"
          f"（未标注方向 {summary['unannotated_directions']} 个，"
          f"未标注站点 {summary['unannotated_stops']} 个）")
    optional = summary.get("optional_checks") or {}
    if not optional.get("symmetry") and not optional.get("monotonic"):
        print("提示：反向对称性、单调性属正常现象，本次未检查"
              "（如需排查可加 --check-symmetry / --check-monotonic）")
    if args.strict and summary["errors"]:
        print("存在标注错误，终止。", file=sys.stderr)
        return 1
    return 0


def _entries_from_git(ref: str, entry_dir: Path) -> Path:
    """把 git 历史里某一版的人工区间录入文件取到临时目录，用于模拟改线迁移。"""
    import subprocess
    import tempfile

    listing = subprocess.run(
        ["git", "ls-tree", "--name-only", "-r", "-z", ref, "--",
         str(entry_dir).replace("\\", "/")],
        capture_output=True)
    if listing.returncode != 0:
        message = listing.stderr.decode("utf-8", "replace").strip()
        raise SystemExit(f"无法读取 git 里的 {ref}：{message}")
    # -z 用 NUL 分隔，避免中文路径被 git 转义成八进制
    files = [name for name in listing.stdout.decode("utf-8").split("\0") if name.endswith(".txt")]
    if not files:
        raise SystemExit(f"git 的 {ref} 里没有找到区间录入文件")
    target = Path(tempfile.mkdtemp(prefix="fare-entries-"))
    for name in files:
        content = subprocess.run(["git", "show", f"{ref}:{name}"], capture_output=True)
        if content.returncode != 0:
            continue
        (target / Path(name).name).write_bytes(content.stdout)
    print(f"已从 git {ref} 取出 {len(list(target.glob('*.txt')))} 个区间录入文件")
    return target


def command_migrate(args: argparse.Namespace) -> int:
    routes = load_routes(args.routes)
    baseline = snapshot_module.read_snapshot(args.baseline) if args.baseline.exists() else None
    entry_dir = args.entry_dir
    source_label = None
    if args.entry_from_git:
        entry_dir = _entries_from_git(args.entry_from_git, args.entry_dir)
        source_label = f"git:{args.entry_from_git}"
    plan = migrate_module.plan_migration(routes, entry_dir, snapshot=baseline,
                                         source_label=source_label)
    written = migrate_module.write_migrated_files(plan, args.target_dir, apply=args.apply)
    _write_outputs(MIGRATION_JSON, args.out_dir / "区间迁移.md", plan,
                   report_module.render_migration(plan))
    summary = plan["summary"]
    print(f"需要迁移 {summary['migrated_directions']} 个方向，"
          f"留空待人工补录 {summary['pending_stops']} 站，"
          f"最远到站失效 {summary['unresolved_farthests']} 处")
    if written:
        target = ENTRY_DIR if args.apply else args.target_dir
        print(f"已写出 {len(written)} 个录入文件到 {relative(target)}")
    if args.apply:
        print("提示：区间文件已覆盖，请运行 python build_fare_interval_data.py 重建票价区间数据")
    if args.entry_from_git:
        # 从 git 取出来的临时目录用完即弃
        shutil.rmtree(entry_dir, ignore_errors=True)
    return 0


def command_check(args: argparse.Namespace) -> int:
    """CI 用：变更 + 校验一起跑，有错误就以非零状态退出。"""
    exit_code = command_lint(args)
    if args.baseline.exists():
        command_changes(args)
    else:
        print(f"跳过变更比对：没有基线快照 {relative(args.baseline)}")
    return exit_code


def build_parser() -> argparse.ArgumentParser:
    # 公共选项同时挂在主解析器和子命令上，
    # 这样 `data_maintain.py lint --strict` 和 `data_maintain.py --strict lint` 都能用。
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--routes", type=Path, default=ROUTES_FILE,
                        help=f"线路数据文件（默认 {relative(ROUTES_FILE)}）")
    common.add_argument("--baseline", type=Path, default=BASELINE_SNAPSHOT,
                        help=f"基线快照（默认 {relative(BASELINE_SNAPSHOT)}）")
    common.add_argument("--out-dir", type=Path, default=REPORTS_DIR,
                        help=f"Markdown 报告输出目录（默认 {relative(REPORTS_DIR)}）")
    common.add_argument("--fare-intervals", type=Path, default=FARE_INTERVALS_FILE,
                        help="票价区间数据文件（校验用）")
    common.add_argument("--review-file", type=Path,
                        default=PROCESSED_DIR / "fare_interval_review.json",
                        help="录入复核清单（校验用）")
    common.add_argument("--entry-dir", type=Path, default=ENTRY_DIR,
                        help=f"人工区间录入目录（默认 {relative(ENTRY_DIR)}）")
    common.add_argument("--target-dir", type=Path, default=MIGRATED_DIR,
                        help=f"迁移结果输出目录（默认 {relative(MIGRATED_DIR)}）")
    common.add_argument("--strict", action="store_true",
                        help="存在错误时以非零状态退出")
    common.add_argument("--check-symmetry", action="store_true",
                        help="lint：额外检查反向区间对称性（默认不查，两边不对称很常见）")
    common.add_argument("--check-monotonic", action="store_true",
                        help="lint：额外检查 1 元区间单调性（默认不查，区间变短很常见）")
    common.add_argument("--apply", action="store_true",
                        help="迁移时直接覆盖人工录入文件（默认先写到待确认目录）")
    common.add_argument("--from-git", metavar="REF", default=None,
                        help="snapshot：从 git 历史（如 89061d2~1）读取该版线路数据作为基线")
    common.add_argument("--entry-from-git", metavar="REF", default=None,
                        help="migrate：用 git 历史里的区间录入文件模拟改线迁移")

    parser = argparse.ArgumentParser(
        description="数据维护：改线监测 / 标注校验 / 区间迁移",
        parents=[common],
        formatter_class=argparse.RawDescriptionHelpFormatter)

    sub = parser.add_subparsers(dest="command", required=True)
    for name, help_text in (
        ("snapshot", "把当前线路数据存成基线快照"),
        ("changes", "与基线对比，生成改线变更清单"),
        ("lint", "校验 1 元区间标注的一致性"),
        ("migrate", "把旧标注迁移到新站序"),
        ("check", "变更 + 校验一起跑（CI 用）"),
    ):
        sub.add_parser(name, help=help_text, parents=[common])
    return parser


COMMANDS = {
    "snapshot": command_snapshot,
    "changes": command_changes,
    "lint": command_lint,
    "migrate": command_migrate,
    "check": command_check,
}


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    return COMMANDS[args.command](args)


if __name__ == "__main__":
    raise SystemExit(main())
