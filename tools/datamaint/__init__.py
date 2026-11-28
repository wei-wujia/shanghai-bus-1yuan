"""数据维护工具包：改线监测、标注一致性校验与区间自动迁移。

三个模块分别对应三件维护工作：

    * snapshot  —— 记录“当时的样子”，作为下次比对的基线
    * diffing   —— 抓取后对比基线，产出站点/走向/票价的变更清单
    * lint      —— 校验 1 元区间标注是否自洽、是否与线路数据和票价对得上
    * migrate   —— 改线后把旧标注迁移到新站序，新增站留空待人工补录
"""

from . import common, diffing, lint, migrate, report, snapshot  # noqa: F401

__all__ = ["common", "diffing", "lint", "migrate", "report", "snapshot"]
