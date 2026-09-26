INPUT_FILE = "data/line_names_8684.txt"
OUTPUT_FILE = "data/line_names_8684.txt"  # 直接覆盖原文件

def deduplicate():
    with open(INPUT_FILE, "r", encoding="utf-8") as f:
        lines = f.readlines()

    clean_set = set()
    for line in lines:
        line = line.strip()
        if not line:
            continue
        # 去掉前缀的 📍 和空格
        line = line.lstrip("📍").strip()
        # 过滤地铁、空值和异常短名称
        if "轨道交通" in line or "金山铁路" in line or "磁悬浮" in line:
            continue
        if len(line) < 2:
            continue
        clean_set.add(line)

    # 排序后写回
    clean_list = sorted(clean_set)
    with open(OUTPUT_FILE, "w", encoding="utf-8") as f:
        for line in clean_list:
            f.write(line + "\n")

    print(f"去重前：{len(lines)} 条")
    print(f"去重后：{len(clean_list)} 条")
    print(f"已保存至：{OUTPUT_FILE}")

if __name__ == "__main__":
    deduplicate()