# 上海 0/1 元公交地图

> - [2026-12-03 版（最新）](https://wei-wujia.github.io/shanghai-bus-1yuan/)
> - [2026-11-28 版](https://wei-wujia.github.io/shanghai-bus-1yuan/archive/2026-11-28/)
> - [2026-11-24 版](https://wei-wujia.github.io/shanghai-bus-1yuan/archive/2026-11-24/)
> - [2026-09-26 版](https://wei-wujia.github.io/shanghai-bus-1yuan/archive/2026-09-26/)

以上海公交线路和站点为基础的交互式地图，重点展示票价为 0 元、固定 1 元，以及存在 1 元可乘区间的公交线路。

## 主要功能

- 高德底图与 GCJ-02 站点坐标叠加展示
- 按线路或站点搜索
- 展示公交线路完整走向、方向和站序
- 展示人工标注的一元可达区间
- 查询自定义距离内的附近站点和线路
- 站点一键高亮 1 元可达范围：把经过本站的所有线路方向、不换乘、1 元能坐到的区间和可达站点一次画在地图上，并列出每个方向的 1 元最远到站
- 按物理位置归组附近站点，同时保留各线路方向的原始站名
- 起终点出行方案查询：每段限 1 元以内（固定 1 元/0 元线路、已标注 1 元最远到站的区间），换乘不限（内部最多 6 段），按每次换乘减 1 元结算，全程只需 1 元；可设置换乘步行上限（默认 500 米）与最多换乘次数，结果优先展示里程较短和站数较少的方案
- 站点详情可将该站设为出行起点或出行终点，直接发起联程查询

## 在线版与本地版

GitHub Pages 在线版仅提供地图浏览和查询，不提供数据写入。

需要录入一元最远到站时，在项目根目录运行本地服务：

```powershell
python serve_bus_tool.py
```

然后访问：

```text
http://127.0.0.1:4173/
```

如只需预览静态地图，也可以运行：

```powershell
python -m http.server 4173 --directory bus_visualization/dist
```

## 数据更新

安装依赖（CI 安装的是锁定版本 `requirements.lock.txt`，升级依赖后用 `pip freeze` 刷新它；
前端开发工具仅需 `npm install`，运行时零依赖）：

```powershell
python -m pip install -r requirements.txt
```

高德 Web 服务密钥通过环境变量提供，不写入源码：

```powershell
$env:AMAP_KEY = "你的高德 Web 服务密钥"
```

处理后的线路数据更新完成后，将其同步到网页目录：

```powershell
python bus_visualization/sync_data.py
```

改了 dist 下的 JS/CSS 后，运行一次版本号同步脚本，把页面里的 ?v= 更新为内容指纹
（漏跑时前端测试会失败并给出提示，CI 部署前也会自动兜底执行）：

```powershell
python tools/bump_asset_versions.py
```

> 全新克隆本仓库后，`bus_visualization/dist/data/` 下的同步 JSON 不在库里
> （与索引一样属同步产物，避免与 data/processed 形成双源），先运行一次
> `python bus_visualization/sync_data.py` 再本地预览或跑前端测试。

这条命令会在复制数据后顺带刷新地图前端用的轻量索引（`bus_visualization/dist/data/map/`），
索引生成逻辑在 `tools/build_map_index.py`：它把约 9.2MB 的 `eligible_routes.json` 压成
约 1.1MB 的检索索引。线路走向分三层加载：首屏只取索引，空闲时先加载抽稀概览让线网
尽快出现，随后后台加载全量原始精度走向（`geometry-full.json`，gzip 后约 1.2MB）并整体
替换，因此最终地图上的每一条线都是原始走向，放大到街道级别也不会失真。

需要单独重建或检查索引时：

```powershell
python tools/build_map_index.py           # 源数据没变则跳过
python tools/build_map_index.py --force   # 强制重建
python tools/build_map_index.py --check   # 校验索引与源数据是否一致（不一致返回非零）
```

索引里记录了源数据的 sha256，`--check` 靠它判断新鲜度，因此不依赖文件时间戳。
前端在索引缺失或不一致时会回退到完整数据，功能不受影响，但首屏会明显变慢，
所以数据更新后建议确认 `python tools/build_map_index.py --check` 通过。

## 数据维护

抓取线路数据只是第一步，真正费时间的是“线路改了以后，人工写的一元区间标注怎么办”。
`tools/data_maintain.py` 把这三件事做成了可重复执行的流程：

```powershell
python tools/data_maintain.py snapshot   # 记录当前数据为基线快照
python tools/data_maintain.py changes    # 与基线对比，生成改线变更清单
python tools/data_maintain.py lint       # 校验一元区间标注的一致性
python tools/data_maintain.py migrate    # 把旧标注迁移到新的站序
python tools/data_maintain.py check      # 校验 + 比对一起跑（CI 用）
```

### 改线监测

`changes` 会对比基线快照与当前数据，按线路列出**站点**（新增/删除/改名/坐标迁移）、
**走向**（折线是否变化、大致偏移多少米）和**票价**（起步价、总票价、票价类型）的变化，
并标出哪些方向需要复核一元区间标注。产物在 `reports/变更清单.md`
（机器可读版本在 `data/processed/route_changes.json`）。

**抓取不需要定期跑。** 改线是低频事件，出一趟车、换一次走向才会发生，
而且高德本身偶尔会有数据抖动，盯得越紧误报越多。目前的做法是：

- 你从运营公告、乘客反馈等渠道得知某条线路改了，告诉我线路名，我用下面的命令
  抓那几条线路，抓完自动出变更清单；
- 或者你自己把线路名写进一个文本文件（每行一条，`#` 开头是注释），一次性抓一批：

```powershell
# 抓指定的几条线路
python fetch_bus_detail_amap.py --retry-line 申川专线 --retry-line 1210路

# 按清单抓一批（推荐，线路名不用敲错）
python fetch_bus_detail_amap.py --lines-file tmp/要重抓的线路.txt

# 全量重抓一遍（约 11 分钟，604 条线路）
python fetch_bus_detail_amap.py --retry-all
```

重抓时新响应先落在 `data/raw/_next/`，和现有数据逐条比对，**只有站点/走向/票价
真的变了才覆盖**，覆盖前把旧文件备份到 `data/raw/_backup/`。所以一次网络抖动或
高德临时返回异常数据都不会把好数据冲掉。抓完自动出变更清单：

```powershell
python fetch_bus_detail_amap.py            # 抓取 + 自动生成变更清单
python fetch_bus_detail_amap.py --no-changes  # 跳过比对
```

基线快照默认放在 `data/snapshots/baseline.json`（不入库，可随时重建）。
快照丢了可以从 git 历史里取回任意一版来比对：

```powershell
python tools/data_maintain.py snapshot --from-git f56d65d   # 用历史版本建立基线
python tools/data_maintain.py changes  --from-git f56d65d   # 直接与历史版本比对
```

### 标注一致性校验

`lint` 检查人工录入的一元区间是否自洽、是否与线路数据和票价字段对得上：

- **是否与票价字段矛盾**：把区间换算成里程，和“全程里程 / 总票价”推出的每元里程
  比较，差得太远就报出来（沪朱高速定班线第 2 站曾标到普安路，就是这样被发现的）；
  另查起步价大于总票价、总票价缺失两类票价字段问题；
- **哪些站还没标注**：逐方向列出留空的站，以及完全没录入的一元起步方向；
- **标注是否还跟得上当前站点顺序**：改线后没迁移会直接报出来。

> **反向对称性和单调性默认不检查。** 这两项在实际运营中属于正常现象：
> 同一线路的两个方向未必走完全相同的物理路（绕行、单向运行、招呼站位置差异），
> 1 元区间也会因为上下车客流、末段收敛而变短。对不上不等于标错了，所以默认关闭，
> 需要排查某条线路时再打开：
>
> ```powershell
> python tools/data_maintain.py lint --check-symmetry --check-monotonic
> ```

产物在 `reports/标注校验.md`（机器可读版本在 `data/processed/annotation_issues.json`），
加 `--strict` 可以在存在错误时以非零状态退出。

> **「1 元最远到站」的口径**：每站标注 1 基的「最远到站站序」，必须严格晚于本站。
> “只能坐到下一站”（起步价只覆盖一站）是合法标注——2026-11-28 核对共 268 处，
> 地图绘制、出行规划、1 元可达高亮三处消费端都会正常采纳；最远 ≤ 本站等价于
> “无区间”，属无效标注，lint 会直接报错（`farthest_not_after_origin`）。
> 三处消费端（app.js 的 `reachableInterval`、transit-planner.js 的 `buildFareModel`、
> yuan-reach.js 的可达计算）对这条口径的实现一致，改口径时三处要同步。

### 改线后区间自动迁移

`migrate` 按站名对齐新旧站序（对不上的站再用坐标兜底），把“最远到站”重新解析到
新站序上：**新增的站留空标成待人工补录**，已撤销的站连同标注一起作废。

结果先写到 `一元起步线路区间录入/migrated/` 供人比对，确认无误后加 `--apply`
覆盖人工录入文件，再跑一次 `python build_fare_interval_data.py` 重建票价区间数据。

```powershell
python tools/data_maintain.py migrate                    # 生成待确认的迁移结果
python tools/data_maintain.py migrate --apply            # 直接覆盖人工录入文件
```

也可以用 git 历史里的旧标注模拟一次改线迁移，看看会改出什么：

```powershell
python tools/data_maintain.py migrate --entry-from-git f56d65d
```

## 版本发布与归档

每个线上版本对应一个 git tag，并在 GitHub Releases 写明本次变动：

1. 提交数据/代码更新，打 tag（如 `v1-2026-12-03`）并推送；
2. 在 GitHub Releases 用该 tag 发布，标题用「12月3日（最新版）」这类格式，
   正文逐条列出线路调整、修复与界面变动；
3. 在 `.github/workflows/deploy-pages.yml` 的 `ARCHIVES` 清单里加一行
   「日期=tag」，部署时会自动把该版本的页面与数据快照放进 `/archive/<日期>/`；
   最新版始终由 main 分支部署在站点根路径。

## 目录说明

- `data/raw/`：保留的高德原始线路响应。**决策：保留入库**——它是 processed 数据的唯一来源与改线比对的依据，且高德未必能原样重抓回历史状态；只保留规范命名的文件，损坏/重复/路径不规范的脏文件应及时清理（2026-11-28 已清理三处：0 字节残片、重复的 01线.json、嵌套路径的乐兴线.json 改名到规范名）
- `data/processed/`：清洗后的线路、票价区间、变更清单与审查结果
- `data/snapshots/`：改线监测的基线快照（不入库，可用 git 历史重建）
- `bus_visualization/dist/data/`：地图前端用的轻量索引、概览走向、全量原始走向与按线路明细（由 `tools/build_map_index.py` 生成，可随时重建）；同目录四个同步 JSON 同属部署产物不入库，本地预览/测试前先跑一次 sync_data.py
- `一元起步线路区间录入/`：人工区间录入文件
- `reports/`：改线变更清单、标注校验报告与区间迁移报告
- `bus_visualization/dist/`：可直接部署的静态地图
- `tests/`：数据处理、候选匹配与数据维护工具测试（`python -m unittest`）；前端单测用 `npm test`（自动发现 `tests/**/*.test.mjs`，Node ≥ 22）
- 代码检查：`npm run lint:py`（ruff）与 `npm run lint:js`（eslint），配置见 `pyproject.toml` / `eslint.config.mjs`，CI 已接入

## 数据与坐标说明

- 线路名称清单和基础站名来自公开公交信息页面。
- 线路详情、道路走向和站点坐标来自高德 Web 服务。
- 坐标保持为 GCJ-02，不转换为 WGS84。
- 地图页面使用高德在线底图，离线环境下底图可能无法显示。

## 权利说明

本仓库暂未附加开源许可证。代码和数据的公开展示不代表授予复制、分发或再利用许可；第三方数据和底图仍受其各自条款约束。
