import requests
from bs4 import BeautifulSoup
import time
import os
import json

# ========== 配置项 ==========
START_URL = "https://shanghai.8684.com.cn/poilist/4"
LINE_SAVE_FILE = "data/line_names_8684.txt"
STOP_SAVE_FILE = "data/all_stops_8684.json"
CACHE_FILE = "data/crawl_8684_cache.json"
REQUEST_DELAY = 1.0

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                  "AppleWebKit/537.36 (KHTML, like Gecko) "
                  "Chrome/126.0.0.0 Safari/537.36",
    "Accept-Language": "zh-CN,zh;q=0.9",
    "Referer": "https://shanghai.8684.com.cn/"
}

def crawl_page(url):
    """
    抓取单页：基于 poi-row / poi-title / poi-meta 结构解析
    返回：(站点列表, 线路集合, 下一页链接)
    """
    try:
        resp = requests.get(url, headers=HEADERS, timeout=15)
        resp.encoding = "utf-8"
        soup = BeautifulSoup(resp.text, "html.parser")
    except Exception as e:
        print(f"请求失败 {url}: {e}")
        return [], set(), None

    stops_on_page = []
    lines_on_page = set()

    # 遍历每一条站点记录
    for row in soup.select(".poi-row"):
        # 1. 提取站点名
        title_tag = row.select_one(".poi-title")
        if not title_tag:
            continue
        stop_name = title_tag.get_text(strip=True)
        if len(stop_name) < 2:
            continue
        stops_on_page.append(stop_name)

        # 2. 提取途经线路
        meta_tag = row.select_one(".poi-meta")
        if meta_tag:
            line_text = meta_tag.get_text(strip=True)
            # 按逗号拆分所有线路
            for line in line_text.split(","):
                line = line.strip()
                # 过滤地铁（含「轨道交通」）和空值
                if line and "轨道交通" not in line:
                    lines_on_page.add(line)

    # 3. 提取下一页链接
    next_url = None
    next_tag = soup.find("a", string="下一页")
    if next_tag and next_tag.get("href"):
        href = next_tag["href"]
        if href.startswith("http"):
            next_url = href
        else:
            next_url = "https://shanghai.8684.com.cn" + href

    return stops_on_page, lines_on_page, next_url

def main():
    os.makedirs("data", exist_ok=True)

    # 加载断点缓存
    if os.path.exists(CACHE_FILE):
        with open(CACHE_FILE, "r", encoding="utf-8") as f:
            cache = json.load(f)
        all_stops = cache.get("stops", [])
        all_lines = set(cache.get("lines", []))
        current_url = cache.get("next_url", START_URL)
        page_num = cache.get("page", 1)
        print(f"加载缓存：已爬 {page_num-1} 页，站点 {len(all_stops)} 个，线路 {len(all_lines)} 条")
    else:
        all_stops = []
        all_lines = set()
        current_url = START_URL
        page_num = 1

    print("开始爬取 8684 上海公交站点与线路...\n")

    while current_url:
        stops, lines, next_url = crawl_page(current_url)

        all_stops.extend(stops)
        all_lines.update(lines)

        print(f"第 {page_num:3d} 页 | 本页站点: {len(stops):2d} 个 | 累计站点: {len(all_stops):5d} 个 | 累计线路: {len(all_lines):4d} 条")

        # 每 10 页保存一次缓存
        if page_num % 10 == 0:
            with open(CACHE_FILE, "w", encoding="utf-8") as f:
                json.dump({
                    "page": page_num + 1,
                    "next_url": next_url,
                    "stops": all_stops,
                    "lines": list(all_lines)
                }, f, ensure_ascii=False)
            print("  [已保存断点缓存]")

        # 到达最后一页判断：没有下一页且本页无数据
        if not next_url and len(stops) == 0:
            print("\n已到达最后一页，爬取结束")
            break

        current_url = next_url
        page_num += 1
        time.sleep(REQUEST_DELAY)

    # 去重排序
    all_stops = sorted(list(set(all_stops)))
    all_lines = sorted(list(all_lines))

    # 保存最终结果
    with open(LINE_SAVE_FILE, "w", encoding="utf-8") as f:
        for line in all_lines:
            f.write(line + "\n")

    with open(STOP_SAVE_FILE, "w", encoding="utf-8") as f:
        json.dump(all_stops, f, ensure_ascii=False)

    # 清理临时缓存
    if os.path.exists(CACHE_FILE):
        os.remove(CACHE_FILE)

    print("\n" + "=" * 50)
    print(f"爬取完成！")
    print(f"共获取站点: {len(all_stops)} 个")
    print(f"共获取线路: {len(all_lines)} 条")
    print(f"线路清单已保存: {LINE_SAVE_FILE}")
    print(f"站点清单已保存: {STOP_SAVE_FILE}")

if __name__ == "__main__":
    main()