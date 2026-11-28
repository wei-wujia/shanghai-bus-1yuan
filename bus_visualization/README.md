# 上海 0/1 元公交可视化

静态地图应用，展示 `data/processed/eligible_routes.json` 中已经抓取的线路和站点。

## 更新数据

上级项目完成新一轮高德抓取后，在本目录运行：

```powershell
python sync_data.py
```

该命令复制 `dist/data/*.json` 后会自动调用 `../tools/build_map_index.py` 刷新
`dist/data/map/` 下的数据：首屏检索索引、抽稀概览走向、全量原始精度走向和按线路明细。
只想复制数据不重建索引时加 `--no-index`；索引生成失败却希望直接报错退出（CI 行为）时加
`--strict-index`。

## 本地打开

浏览器安全策略不允许直接双击 HTML 读取 JSON，请启动本地静态服务：

```powershell
python -m http.server 4173 --directory dist
```

然后访问 `http://127.0.0.1:4173/`。

源数据与高德底图均使用 GCJ-02 坐标，可直接叠加显示，不修改源文件。
