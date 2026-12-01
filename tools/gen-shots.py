#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
从 doc/屌丝的开挂人生.docx 的分镜头脚本表，生成可直接喂给视频大模型的镜头语言 prompt。

策略：把同一段落内连续的短镜头合并成一条 ≤12s 的生成任务，
在 prompt 内部用「分镜 N，AsBs，景别，运镜」带时间码区分子镜头。
这样既不浪费生成时长，也不用逐条裁剪。

输出：
  doc/storyboard/EP01.json ... EP80.json   —— CineStudio「分镜脚本 → 导入 JSON」可直接导入
  doc/storyboard/全剧镜头总表.md            —— 人工校对用的总表
  doc/storyboard/index.json                —— 汇总统计

用法：
  python3 tools/gen-shots.py

只依赖 Python 3 标准库。改 tools/shot-bible.json 后重跑即可，不必改本文件。
"""

import json
import argparse
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOCX = ROOT / "doc" / "屌丝的开挂人生.docx"
BIBLE = Path(__file__).resolve().parent / "shot-bible.json"
OUTDIR = ROOT / "doc" / "storyboard"

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


# --------------------------------------------------------------------------
# 1. 读 docx
# --------------------------------------------------------------------------
def read_docx_paragraphs(path):
    with zipfile.ZipFile(path) as z:
        xml = z.read("word/document.xml")
    root = ET.fromstring(xml)
    out = []
    for p in root.iter(W + "p"):
        txt = "".join(t.text or "" for t in p.iter(W + "t")).strip()
        if txt:
            out.append(txt)
    return out


# --------------------------------------------------------------------------
# 2. 解析分镜表
# --------------------------------------------------------------------------
EP_RE = re.compile(r"^第(\d+)集\s*[·・]\s*(.+)$")
SEC_RE = re.compile(r"^(\d+(?:\.\d+)?)\s*s\b")
BLOCK_RE = re.compile(r"^【(.+?)】$")
NUM_RE = re.compile(r"^\d{1,3}$")


def parse_shots(paras):
    """扫描段落流，抽出每一行镜头。"""
    shots = []
    ep = ep_title = None
    block = ""
    i, n = 0, len(paras)
    while i < n:
        line = paras[i]

        m = EP_RE.match(line)
        if m:
            ep, ep_title = int(m.group(1)), m.group(2).strip()
            block = ""
            i += 1
            continue

        m = BLOCK_RE.match(line)
        if m:
            block = m.group(1).strip()
            i += 1
            continue

        # 一行镜头 = 镜号 / 景别 / 运镜 / 时长 / 画面内容 [/ 台词音效]
        if ep and NUM_RE.fullmatch(line) and i + 4 < n and SEC_RE.match(paras[i + 3]):
            audio = paras[i + 5] if i + 5 < n else ""
            if NUM_RE.fullmatch(audio) or BLOCK_RE.match(audio) or EP_RE.match(audio):
                audio = ""  # 本镜没有台词列
            shots.append(
                {
                    "ep": ep,
                    "epTitle": ep_title,
                    "block": block,
                    "no": int(line),
                    "rawSize": paras[i + 1].strip(),
                    "rawMove": paras[i + 2].strip(),
                    "rawSec": float(SEC_RE.match(paras[i + 3]).group(1)),
                    "visual": paras[i + 4].strip(),
                    "audio": audio.strip(),
                }
            )
            i += 5
            continue

        i += 1
    return shots


# --------------------------------------------------------------------------
# 3. 文本清洗
# --------------------------------------------------------------------------
def make_simplifier(trad_map):
    table = {ord(k): v for k, v in trad_map.items()}
    return lambda s: s.translate(table)


def collect_speakers(shots, simplify):
    """从每个台词单元格的开头收集说话人标签——这个位置无歧义，
    再拿这批已知标签去切分句中出现的标签，避免把「…哒哒哒声」的「声」
    误当成人名的一部分（例：声陈默(OS)：）。"""
    vocab = set()
    for s in shots:
        m = re.match(r"^([^：:]{1,10})[：:]", simplify(s["audio"]).strip())
        if m:
            label = m.group(1).strip()
            if label not in ("音效", "音乐", "音樂") and not label.startswith("字幕"):
                vocab.add(label)
    return sorted(vocab, key=len, reverse=True)


OS_RE = re.compile(r"\(OS\)|（OS）|内心独白|画外|旁白")


def split_audio(audio, simplify, speakers):
    """把「台词/音效/音乐」一列拆成 对白 / 旁白 / 音效 三份。

    旁白单独拎出来很关键：(OS) 和内心独白是画外音，人物不该开口，
    混进对白会让模型给角色配上口型。
    """
    a = re.sub(r"\s+", " ", simplify(audio)).strip()
    if not a:
        return [], [], []

    sound_tags = ["音效", "音乐", "音樂"]
    labels = sound_tags + list(speakers)
    label_re = re.compile("(" + "|".join(re.escape(x) for x in labels) + r")\s*[：:]")
    marks = [(m.start(), m.end(), m.group(1)) for m in label_re.finditer(a)]
    if not marks:
        return [a], [], []

    lines, narration, sound = [], [], []
    for idx, (start, end, label) in enumerate(marks):
        stop = marks[idx + 1][0] if idx + 1 < len(marks) else len(a)
        body = a[end:stop].strip().strip("；;")
        if not body:
            continue
        if label in sound_tags:
            sound.append(body)
            continue
        # 说话人后面紧跟的括号：短的是情绪提示留在台词里，长的是表演动作
        raw_label = a[start:end - 1].strip()
        is_os = bool(OS_RE.search(raw_label) or OS_RE.search(body[:14]))
        speaker = re.sub(r"\(OS\)|（OS）", "", raw_label).strip()
        (narration if is_os else lines).append((speaker, body))
    return lines, narration, sound


PAREN = re.compile(r"[（(]([^（）()]*)[）)]")
ACT_MIN = 12  # 超过这个长度的括注算表演动作，不算情绪提示


def peel_parens(text):
    """台词里的括注分两种：短的是情绪/语气提示，该挂到说话人名后面；
    长的是表演动作，该挪进画面描述。两种都不能留在引号里，
    否则模型会把「（回头看了一眼屋内）」当成台词念出来。"""
    tags, acts = [], []

    def take(m):
        body = m.group(1).strip()
        if not body:
            return ""
        (acts if len(body) >= ACT_MIN else tags).append(body)
        return ""

    clean = re.sub(r"\s+", "", PAREN.sub(take, text)).strip("，。、； ")
    return clean, tags, acts


# --------------------------------------------------------------------------
# 4. prompt 组装
# --------------------------------------------------------------------------
class PromptBuilder:
    def __init__(self, bible, speakers):
        self.b = bible
        self.speakers = speakers
        self.simplify = make_simplifier(bible["traditionalMap"])
        self.modern_re = re.compile("|".join(map(re.escape, bible["modernKeywords"])))
        self.title_re = re.compile(
            "|".join(map(re.escape, bible.get("titleCardKeywords", []))) or r"(?!)"
        )
        # 角色名按长度倒序，避免「苏平」被「苏小婉」之类误吃
        self.names = sorted(bible["characters"], key=len, reverse=True)
        self.ladder = bible["durationLadder"]
        # 地点后缀按长度倒序，「审讯室」要先于「室」命中
        self.scene_sufs = sorted(bible["sceneTemplates"], key=len, reverse=True)
        # 前缀不许含虚词，否则「陈默在京城」会被整段当成地点名
        self.loc_re = re.compile(
            r"([一-龥]{0,5}?(?:" + "|".join(map(re.escape, self.scene_sufs)) + r"))"
        )
        self.loc_stop = set("在的走到从与和把将了个是有对向被就还也都不")

    # -- 时长 -------------------------------------------------------------
    def snap_seconds(self, sec):
        for step in self.ladder:
            if sec <= step:
                return step
        return self.ladder[-1]

    # -- 时代 -------------------------------------------------------------
    def era(self, visual):
        return "modern" if self.modern_re.search(visual) else "ancient"

    # -- 光线 -------------------------------------------------------------
    def _match_light(self, hay, era, location_ok):
        for rule in self.b["lighting"]:
            if rule.get("era") and rule["era"] != era:
                continue
            if rule.get("scope") == "location" and not location_ok:
                continue
            for kw in rule["kw"]:
                if kw in hay:
                    return rule["text"]
        return None

    def lighting(self, visual, block, era):
        """地点只认开头两句——「镇江关卡……旁边巡抚衙门的茶棚」不该被后半句的
        『衙』拽去用厅堂内景的光。天气和时辰全文都能命中，因为「天已经黑了」
        这类交代常写在末尾。"""
        head = "。".join(re.split(r"[。！？]", visual)[:2])
        return (
            self._match_light(head + " " + block, era, location_ok=True)
            or self._match_light(visual, era, location_ok=False)
            or self.b["lightingDefault"][era]
        )

    # -- 场景 -------------------------------------------------------------
    def scene_block(self, text, block, era):
        """按地点词的后缀套空间环境模板。

        取「后缀最长」的那个匹配，而不是第一个：「陈默在京城的临时宅邸」里
        『城』先出现，但真正的地点是『宅邸』——后缀越长越具体。
        """
        head = "。".join(re.split(r"[。！？]", text)[:2])
        for name in self.names:  # 先摘掉人名，别把「陈默」并进地点
            head = head.replace(name, "、")
        best = None
        for m in self.loc_re.finditer(head):
            loc = m.group(1)
            # 掐掉前缀里的虚词，「在京城」→「京城」
            while loc and loc[0] in self.loc_stop:
                loc = loc[1:]
            if not loc:
                continue
            for suf in self.scene_sufs:
                if loc.endswith(suf):
                    score = (len(suf), m.start())
                    if best is None or score > best[0]:
                        best = (score, loc, suf)
                    break
        if best:
            _, loc, suf = best
            return loc, f"以{loc}为空间环境参考，{self.b['sceneTemplates'][suf]}"
        name = block.split("·")[-1] if block else ""
        return name, "空间环境参考：" + self.b["sceneDefault"][era]

    # -- 角色 -------------------------------------------------------------
    def describe(self, name, ep, era):
        spec = self.b["characters"][name]
        if era == "modern" and spec.get("modern"):
            return spec["modern"]
        for lo, hi, text in spec.get("phases", []):
            if lo <= ep <= hi:
                return text
        return spec["base"]

    def cast_of(self, text, ep, era):
        """按在文本中首次出现的顺序列出角色，供「人设」段使用。"""
        hits = [(text.find(n), n) for n in self.names if n in text]
        return [(n, self.describe(n, ep, era)) for _, n in sorted(hits)]

    # -- 单个子镜头的一行 -------------------------------------------------
    def sub_shot_line(self, idx, start, end, shot, is_card):
        b = self.b
        smap = b["shotSizeMap"].get(
            shot["rawSize"], {"phrase": "中景，人物腰部以上入画"}
        )
        cmap = b["cameraMap"].get(
            shot["rawMove"], {"phrase": "机位固定，画面稳定无位移"}
        )

        body = self.simplify(shot["visual"])
        if is_card:
            black = "黑屏" in body
            body = re.sub(r"[（(]?(?:艺术字)?字幕[：:][^。；]*[。；]?", "", body)
            body = re.sub(r"[^。；]*(?:剧名字幕|片名字幕|字幕)[^。；]*[。；]?", "", body)
            body = re.sub(r"(黑屏|屏幕弹出|弹出)", "", body)
            body = re.sub(r"[，。、；\s]+", "。", body).strip("。 ")
            body = ("纯黑画面，画幅中央完全留空" + ("；" + body if body else "")) if black else (
                body or "纯黑画面，画幅中央完全留空，无任何内容"
            )

        lines, narration, sound = split_audio(shot["audio"], self.simplify, self.speakers)

        acts = []
        dlg, nar = [], []
        for bucket, out in ((lines, dlg), (narration, nar)):
            for speaker, text in bucket:
                text, tags, a = peel_parens(text)
                acts += a
                if not text:
                    # 整条只有括注，没有实际台词 —— 全部并进表演
                    acts += tags
                    continue
                tag = f"（{'，'.join(tags)}）" if tags else ""
                out.append(f"{speaker}{tag}：「{text}」")

        seg = [
            f"分镜 {idx}，{start:g}s-{end:g}s，{smap['phrase']}，{cmap['phrase']}。",
            body.rstrip("。"),
        ]
        if acts:
            seg.append("；表演：" + "；".join(x.rstrip("。") for x in acts))
        if dlg:
            seg.append("；对白：" + " ".join(dlg))
        if nar:
            seg.append("；旁白（画外音，角色不开口）：" + " ".join(nar))
        if sound:
            seg.append("；音效：" + "、".join(x.rstrip("。") for x in sound))
        return seg[0] + "".join(seg[1:]) + "。", dlg, nar

    # -- 主入口：一条 clip = 一次生成 -------------------------------------
    def build(self, clip):
        b = self.b
        ep = clip[0]["ep"]
        block = self.simplify(clip[0]["block"])
        all_visual = "".join(self.simplify(s["visual"]) for s in clip)
        all_text = all_visual + "".join(self.simplify(s["audio"]) for s in clip)
        era = self.era(all_visual)
        is_card = any(
            s["rawSize"] == "字幕" or self.title_re.search(self.simplify(s["visual"]))
            for s in clip
        )

        raw_total = sum(s["rawSec"] for s in clip)
        target = self.snap_seconds(raw_total)

        # 子镜头时间码累加；总长不足最小档时，把最后一镜拉长填满
        subs, dlg_all, nar_all = [], [], []
        t = 0.0
        for i, s in enumerate(clip, 1):
            end = t + s["rawSec"]
            if i == len(clip):
                end = float(target)
            line, dlg, nar = self.sub_shot_line(i, t, end, s, is_card)
            subs.append(line)
            dlg_all += dlg
            nar_all += nar
            t = end

        loc, scene_desc = self.scene_block(all_visual, block, era)
        cast = self.cast_of(all_text, ep, era)
        light = self.lighting(all_visual, block, era)

        sections = []
        if cast:
            sections.append(
                "人设\n" + "\n".join(f"{n}：{d}。" for n, d in cast)
            )
        sections.append("场景\n" + scene_desc + "。")
        sections.append("画面风格\n" + b["promptStyle"][era] + "。")
        sections.append("影调\n" + light + "。")
        constraints = b["constraints"][era]
        if is_card:
            constraints += "；画幅中央为后期叠加片名预留干净留白"
        sections.append("全局约束\n" + constraints + "。")
        sections.append("画面内容\n" + "\n".join(subs))
        prompt = "\n\n".join(sections)

        nos = [s["no"] for s in clip]
        notes = []
        if len(clip) > 1:
            notes.append(
                "合并原镜 %d-%d（%s）"
                % (nos[0], nos[-1], "+".join(f"{s['rawSec']:g}s" for s in clip))
            )
        else:
            notes.append(f"原镜 {nos[0]}")
        if target > raw_total:
            notes.append(
                f"原设计 {raw_total:g}s，最小档 {target}s，末镜已拉长填满；剪辑可裁到 {raw_total:g}s"
            )
        if is_card:
            notes.append("片名/字幕卡：字幕后期合成")
        specials = {s["rawSize"] for s in clip} & {"蒙太奇", "闪回"}
        if specials:
            notes.append("特殊镜头：" + "、".join(sorted(specials)))
        if {s["rawMove"] for s in clip} & {"快切", "交叉快切", "特写快切"}:
            notes.append("含快切，节奏在剪辑台微调")
        if era == "modern":
            notes.append("现代戏")

        return {
            "scene": (block or loc or f"第{ep}集"),
            "shotSize": b["shotSizeMap"].get(clip[0]["rawSize"], {}).get("app", "中景"),
            "cameraMove": b["cameraMap"].get(clip[0]["rawMove"], {}).get("app", "固定"),
            "description": prompt,
            "dialogue": "  ".join(dlg_all + nar_all),
            "seconds": target,
            "mode": "text",
            "note": " | ".join(notes),
            # 校对用的原始字段（导入时被 normalizeShot 忽略，不进 localStorage）
            "_src": {
                "ep": ep,
                "nos": nos,
                "era": era,
                "card": is_card,
                "rawSec": raw_total,
                "location": loc,
                "subShots": len(clip),
            },
        }


# --------------------------------------------------------------------------
# 5. 合并
# --------------------------------------------------------------------------
def merge_clips(shots, pb):
    """同一集、同一段落【】、同一时代内，连续镜头贪心合并到 ≤ maxSeconds。
    段落标题是编剧自己划的场景边界，跨过去会把两个地点塞进一条生成，所以不跨。"""
    cfg = pb.b.get("merge", {})
    if not cfg.get("enabled", True):
        return [[s] for s in shots]
    cap = pb.b["maxSeconds"]
    max_sub = cfg.get("maxSubShots", 6)

    clips, cur, prev = [], [], None
    for s in shots:
        key = (s["ep"], s["block"], pb.era(pb.simplify(s["visual"])))
        too_long = sum(x["rawSec"] for x in cur) + s["rawSec"] > cap
        if cur and (prev != key or too_long or len(cur) >= max_sub):
            clips.append(cur)
            cur = []
        # 单镜本身就超上限：切成多段（本剧最长 10s，用不到，留作改本兜底）
        if s["rawSec"] > cap:
            if cur:
                clips.append(cur)
                cur = []
            left = s["rawSec"]
            part = 1
            while left > 0:
                take = min(cap, left)
                piece = dict(s, rawSec=take, no=s["no"])
                piece["visual"] = f"（本镜第{part}段）" + piece["visual"]
                clips.append([piece])
                left -= take
                part += 1
            prev = None
            continue
        cur.append(s)
        prev = key
    if cur:
        clips.append(cur)
    return clips


# --------------------------------------------------------------------------
# 6. 输出
# --------------------------------------------------------------------------
def main():
    if not DOCX.exists():
        sys.exit(f"找不到剧本：{DOCX}")
    bible = json.loads(BIBLE.read_text(encoding="utf-8"))

    shots = parse_shots(read_docx_paragraphs(DOCX))
    if not shots:
        sys.exit("没解析到任何镜头，检查 docx 表格结构是否变了")

    simplify = make_simplifier(bible["traditionalMap"])
    pb = PromptBuilder(bible, collect_speakers(shots, simplify))

    by_ep = {}
    for s in shots:
        by_ep.setdefault(s["ep"], []).append(s)
    bad = [
        ep for ep, ss in by_ep.items()
        if [x["no"] for x in ss] != list(range(1, len(ss) + 1))
    ]
    if bad:
        print(f"⚠️  镜号不连续的集：{bad}", file=sys.stderr)

    OUTDIR.mkdir(parents=True, exist_ok=True)
    for f in OUTDIR.glob("EP*.json"):
        f.unlink()

    md = [
        "# 《屌丝的开挂人生》全剧镜头语言总表",
        "",
        "由 `tools/gen-shots.py` 从 `doc/屌丝的开挂人生.docx` 自动生成，"
        "风格与角色词条见 `tools/shot-bible.json`。",
        "同一段落内的连续短镜已合并成一条 ≤12s 的生成任务，"
        "prompt 内用「分镜 N，AsBs」带时间码区分子镜头。",
        "",
    ]
    index = []
    stats = {"shots": 0, "clips": 0, "modern": 0, "padded": 0, "special": 0}
    total_gen = total_cut = 0

    for ep in sorted(by_ep):
        ss = by_ep[ep]
        title = ss[0]["epTitle"]
        clips = merge_clips(ss, pb)
        out = [pb.build(c) for c in clips]

        gen = sum(x["seconds"] for x in out)
        cut = sum(x["_src"]["rawSec"] for x in out)
        total_gen += gen
        total_cut += cut
        stats["shots"] += len(ss)
        stats["clips"] += len(out)
        stats["modern"] += sum(1 for x in out if x["_src"]["era"] == "modern")
        stats["padded"] += sum(1 for x in out if x["seconds"] > x["_src"]["rawSec"])
        stats["special"] += sum(1 for x in out if x["_src"]["card"])

        path = OUTDIR / f"EP{ep:02d}.json"
        path.write_text(
            json.dumps(
                {
                    "name": f"第{ep:02d}集 {title}",
                    "size": "720P",
                    "aspect_ratio": "9:16",
                    "shots": out,
                },
                ensure_ascii=False,
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        index.append(
            {
                "ep": ep,
                "title": title,
                "file": path.name,
                "srcShots": len(ss),
                "clips": len(out),
                "genSeconds": gen,
                "cutSeconds": cut,
            }
        )

        md += [
            f"## 第{ep:02d}集 · {title}",
            "",
            f"原 {len(ss)} 镜 → {len(out)} 条生成任务｜生成 {gen}s｜成片约 {cut:g}s"
            f"（约 {cut/60:.1f} 分钟）",
            "",
        ]
        for x in out:
            md += [
                f"### 任务 {'-'.join(map(str, x['_src']['nos']))}"
                f"（{x['scene']}｜{x['seconds']}s｜{x['_src']['subShots']} 个子分镜）",
                "",
                f"> {x['note']}",
                "",
                "```",
                x["description"],
                "```",
                "",
            ]

    (OUTDIR / "index.json").write_text(
        json.dumps(
            {
                "total": stats,
                "totalGenSeconds": total_gen,
                "totalCutSeconds": total_cut,
                "episodes": index,
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    (OUTDIR / "全剧镜头总表.md").write_text("\n".join(md), encoding="utf-8")

    waste = (total_gen / total_cut - 1) * 100 if total_cut else 0
    print(f"✅ {len(by_ep)} 集｜原 {stats['shots']} 镜 → {stats['clips']} 条生成任务"
          f"（少 {(1-stats['clips']/stats['shots'])*100:.0f}%）  →  {OUTDIR}")
    print(f"   生成 {total_gen}s（约 {total_gen/60:.0f} 分钟）｜成片 {total_cut:.0f}s"
          f"｜补齐浪费 {waste:.1f}%")
    print(f"   现代戏 {stats['modern']} 条｜需补齐 {stats['padded']} 条｜字幕卡 {stats['special']} 条")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="将既有分镜 DOCX 转换为 CineStudio JSON")
    parser.add_argument("--input", type=Path, default=DOCX)
    parser.add_argument("--output", type=Path, default=OUTDIR)
    args = parser.parse_args()
    DOCX, OUTDIR = args.input, args.output
    # 拒绝异常压缩包，避免解析时无上限解压。
    with zipfile.ZipFile(DOCX) as archive:
        entries = archive.infolist()
        if len(entries) > 2000 or sum(e.file_size for e in entries) > 50 * 1024 * 1024:
            sys.exit("DOCX 解压后过大")
    main()
