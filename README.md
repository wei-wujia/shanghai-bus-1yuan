# 上海 0/1 元公交地图

> - [2026-11-24 版（最新）](https://wei-wujia.github.io/shanghai-bus-1yuan/)
> - [2026-09-26 版](https://wei-wujia.github.io/shanghai-bus-1yuan/archive/2026-09-26/)

以上海公交线路和站点为基础的交互式地图，重点展示票价为 0 元、固定 1 元，以及存在 1 元可乘区间的公交线路。

## 主要功能

- 高德底图与 GCJ-02 站点坐标叠加展示
- 按线路或站点搜索
- 展示公交线路完整走向、方向和站序
- 展示人工标注的一元可达区间
- 查询自定义距离内的附近站点和线路
- 按物理位置归组附近站点，同时保留各线路方向的原始站名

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

安装依赖：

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

## 目录说明

- `data/raw/`：保留的高德原始线路响应
- `data/processed/`：清洗后的线路、票价区间和审查结果
- `一元起步线路区间录入/`：人工区间录入文件
- `bus_visualization/dist/`：可直接部署的静态地图
- `tests/`：数据处理与候选匹配测试

## 数据与坐标说明

- 线路名称清单和基础站名来自公开公交信息页面。
- 线路详情、道路走向和站点坐标来自高德 Web 服务。
- 坐标保持为 GCJ-02，不转换为 WGS84。
- 地图页面使用高德在线底图，离线环境下底图可能无法显示。

## 权利说明

本仓库暂未附加开源许可证。代码和数据的公开展示不代表授予复制、分发或再利用许可；第三方数据和底图仍受其各自条款约束。
