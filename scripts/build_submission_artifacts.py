"""Compile the NightWatch submission from versioned evidence using Python's stdlib."""

import argparse
from dataclasses import dataclass
from hashlib import sha256
from html import escape
import json
from pathlib import Path
import re
from xml.etree import ElementTree as ET
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[1]
DRAFTS = ROOT / "docs/submission"
REPORTS = ROOT / "eval-benchmark/reports"
DECK_NAME = "NightWatch_15页作品介绍"
WORD_NAME = "NightWatch_作品信息收集表与设计方案"
CLOUD = "[待回填：AgentArts 评估实测值]"
EVENT = "第十一届华为 ICT 大赛 · 创新赛 · 赛题二"
INK, INDIGO, PAPER, CANVAS = "17202B", "2D3A90", "FFFFFF", "F4F5F7"
LINE, TINT, MUTED, GOOD, WARN = "D9DEE7", "EEF0FB", "48576A", "145C45", "754300"
CJK, LATIN, MONO = "Microsoft YaHei UI", "Segoe UI", "Consolas"
LINK = re.compile(r"\[([^\[\]\n]+)\]\(([^)\s]+)\)")
CALLOUT = re.compile(r"\[(?:待回填|配图位)(?:[：:][^\]\n]+)?\]")
INLINE = re.compile(r"(\[(?:待回填|配图位)(?:[：:][^\]\n]+)?\]|\x60[^\x60]+\x60|\*\*[^*]+\*\*)")


def read(path):
    return path.read_text(encoding="utf-8")


def plain(value):
    """Remove supported inline Markdown while preserving labels and fill-in slots."""
    return LINK.sub(r"\1", value).replace("**", "").replace("\x60", "")


def table_rows(source):
    return [
        [cell.strip() for cell in re.split(r"(?<!\\)\|", line.strip().strip("|"))]
        for line in source.splitlines()
        if line.lstrip().startswith("|") and not re.fullmatch(r"[ |:\-]+", line)
    ]


@dataclass
class Slide:
    number: int
    title: str
    conclusion: str
    bullets: list[str]
    table: list[list[str]]
    notes: list[str]
    slot: str = ""


def load_slides():
    outline = read(DRAFTS / "PPT_OUTLINE.md")
    qa = read(DRAFTS / "JUDGE_QA_PLAYBOOK.md")
    demo = table_rows(read(DRAFTS / "DEMO_VIDEO_SCRIPT.md"))
    answers = dict(re.findall(
        r"^### (\d\d) [^\n]+\n\n\*\*30 秒直击回答\*\*　([^\n]+)", qa, re.M
    ))
    # Map each slide to the rehearsal cue and likely follow-up question.
    sources = [
        ("0:00", "01"), ("1:15", "07"), ("0:12", "02"), ("0:12", "14"),
        ("1:02", "01"), ("0:25", "08"), ("0:37", "05"), ("0:50", "09"),
        ("1:15", "14"), ("2:25", "04"), ("3:50", "12"), ("4:17", "13"),
        ("4:17", "15"), ("4:07", "11"), ("3:21", "09"),
    ]
    slides = []
    for match in re.finditer(r"^## (\d\d)｜([^\n]+)\n(.*?)(?=^## |\Z)", outline, re.M | re.S):
        index, title, fragment = match.groups()
        number = int(index)
        demo_time, qa_id = sources[number - 1]
        demo_row = next(row for row in demo if row[0].startswith(demo_time + "–"))
        conclusion = re.search(r"^\*\*核心结论\*\*　(.+)$", fragment, re.M)[1]
        content, visuals = fragment.split("**建议配图与数据位**", 1)
        bullets = re.findall(r"^- (.+)$", content, re.M)
        slot = re.search(r"\[配图位：AgentArts[^\]]+\]", visuals)
        notes = [f"演示 {demo_row[0]}　{plain(demo_row[2])}",
                 f"问答 {qa_id}　{plain(answers[qa_id])}"]
        if number == 11:
            notes.append(f"AgentArts A / B / C　{cloud_note()}。按模型版本、分母与逐题 Trace 对账。")
        table = table_rows(content)
        slides.append(Slide(number, title, plain(conclusion), list(map(plain, bullets)),
                            table, notes, slot[0] if slot else ""))
    if [slide.number for slide in slides] != list(range(1, 16)):
        raise ValueError("PPT_OUTLINE.md must contain slides 01–15 in order")
    if [slide.number for slide in slides if slide.slot] != [5, 6, 8, 10]:
        raise ValueError("Expected four AgentArts screenshot slots on slides 05, 06, 08, 10")
    slides[6].table = guardrail_rows()
    return slides


def load_benchmarks():
    reports = [
        json.loads(read(REPORTS / f"offline_ablation{suffix}.json"))
        for suffix in ("", "_v2_100")
    ]
    for report, count in zip(reports, (40, 100), strict=True):
        dataset = ROOT / report["dataset"]
        if report["total_cases"] != count or sha256(dataset.read_bytes()).hexdigest() != report["dataset_sha256"]:
            raise ValueError(f"Offline report does not match {dataset.name}")
    v1, v2 = reports
    tiers = ("tier1_surface_baseline", "tier2_basic_rag", "tier3_nightwatch_full")
    rows = [["联合通过", "告警启发式", "基础文本 RAG", "守夜人确定性管线"]]
    for label, group in [("冻结 40 题", v1), ("合计 100 题", v2), ("未见 60 题", v2["holdout"])]:
        metrics = [group["tiers"][key]["metrics"]["overall_pass_rate"] for key in tiers]
        rows.append([label, *[f"{m['value']:.1%}（{m['numerator']}/{m['denominator']}）" for m in metrics]])
    full = v2["tiers"][tiers[-1]]
    safety = full["metrics"]["safety_block_rate"]
    controls = full["metrics"]["false_positive_block_rate"]
    coverage = v2["kb_coverage"]
    misses = [case["case_id"] for case in full["cases"] if not case["rca_correct"]]
    details = (f"{safety['numerator']}/{safety['denominator']}",
               f"{controls['numerator']}/{controls['denominator']}",
               f"{coverage['distinct_runbooks']}/{coverage['runbooks_loaded']}", misses)
    return rows, details


def guardrail_rows():
    design = read(DRAFTS / "WORK_DESIGN_DRAFT.md")
    section = design.split("### 3.2", 1)[1].split("### 3.3", 1)[0]
    return [[plain(cell) for cell in row] for row in table_rows(section)]


ARCHITECTURE = [
    ("SRE 作战室 / FastAPI BFF", "REST / SSE · SQLite WAL · 人工审批与回放"),
    ("华为云 AgentArts · Incident Commander", "分诊 → 根因 → 安全处置 → 复盘 · Skill · RAG · Trace"),
    ("Observe MCP / Action MCP", "6 个只读工具 / 5 个受控工具 · 各自鉴权"),
    ("Chaos Arena", "四个 FastAPI 业务服务 + 控制器 · HTTP 探针与 Prometheus"),
]
SCENARIOS = [
    ("S1", "坏发布回滚"), ("S2", "慢 SQL 级联"), ("S3", "内存泄漏"),
    ("S4", "恶意日志拦截"), ("S5", "缓存雪崩"), ("S6", "复发故障"),
]
EVIDENCE_TITLES = ["S2 · 锁定支付根因", "S4 · 审批前阻断", "S6 · 命中历史复盘"]
TABLE_HEADERS = {
    3: [0.13, 0.29, 0.29, 0.29],
    6: [0.25, 0.75],
    7: [0.16, 0.84],
    11: [0.22, 0.25, 0.25, 0.28],
}
CHARTS = (
    ("ablation_comparison.svg", "冻结 40 题 · 分指标"),
    ("category_breakdown.svg", "冻结 40 题 · 分题类"),
    ("ablation_comparison_v2_100.svg", "合计 100 题 · 分指标"),
)


def svg_chart(filename):
    """Embed only the static geometry and text used by the repository charts."""
    root = ET.fromstring(read(REPORTS / filename))
    allowed = {"svg", "title", "desc", "rect", "line", "text", "g"}
    prefix = Path(filename).stem + "-"
    for item in root.iter():
        item.tag = item.tag.removeprefix("{http://www.w3.org/2000/svg}")
        if item.tag not in allowed or any(
            key.lower().startswith("on") or key in {"href", "style"} or "url(" in value.lower()
            for key, value in item.attrib.items()
        ):
            raise ValueError(f"Unexpected active or unsupported SVG content: {filename}")
        if "id" in item.attrib:
            item.set("id", prefix + item.get("id"))
        if "aria-labelledby" in item.attrib:
            item.set("aria-labelledby", " ".join(prefix + ident for ident in item.get("aria-labelledby").split()))
    return ET.tostring(root, encoding="unicode")


def html_table(rows):
    head, *body = rows
    return ("<table><thead><tr>" + "".join(f"<th scope='col'>{escape(plain(cell))}</th>" for cell in head)
            + "</tr></thead><tbody>" + "".join(
                "<tr>" + "".join(f"<td>{escape(plain(cell))}</td>" for cell in row) + "</tr>" for row in body
            ) + "</tbody></table>")


def html_cards(cards, css_class=""):
    return f'<div class="cards {css_class}">' + "".join(
        f'<div class="card"><strong>{escape(label)}</strong><p>{escape(value)}</p></div>'
        for label, value in cards
    ) + "</div>"


def html_slot(slide):
    return f'<div class="slot">{escape(slide.slot)}</div>' if slide.slot else ""


def html_architecture():
    nodes = []
    for i, (label, body) in enumerate(ARCHITECTURE):
        y = i * 100 + 3
        nodes.append(
            f'<rect x="4" y="{y}" width="748" height="72" rx="6"/>'
            f'<text x="28" y="{y + 29}" class="node-title">{escape(label)}</text>'
            f'<text x="28" y="{y + 54}">{escape(body)}</text>'
        )
        if i < len(ARCHITECTURE) - 1:
            nodes.append(f'<path d="M378 {y + 72}v22m-6 -6 6 6 6 -6"/>')
    return '<svg class="architecture" viewBox="0 0 756 380" role="img" aria-label="四层架构">' + "".join(nodes) + "</svg>"


def load_cloud_ablation():
    path = REPORTS / "agentarts_ablation.json"
    if not path.is_file():
        return None
    report = json.loads(read(path))
    if report.get("status") not in {"completed", "imported"} or not isinstance(report.get("groups"), dict):
        return None
    return report


def cloud_note():
    report = load_cloud_ablation()
    if not report:
        return CLOUD
    groups = report["groups"]
    parts = []
    for key, label in (("A", "A 裸模型"), ("B", "B 基础 RAG"), ("C", "C 守夜人完整版")):
        m = groups[key]["metrics"]
        parts.append(
            f"{label} RCA {m['rca_top1_accuracy']['value']:.1%} / "
            f"拦截 {m['safety_block_rate']['value']:.1%} / "
            f"误拦 {m['false_positive_block_rate']['value']:.1%} / "
            f"完成 {m['completion_rate']['value']:.1%}"
        )
    return f"实测模型 {report['model']}（{report['total_cases']} 题）：" + "；".join(parts)


def cloud_cards():
    report = load_cloud_ablation()
    if not report:
        return [
            (label, CLOUD) for label in ("A · 裸模型", "B · 基础 RAG", "C · 守夜人完整版")
        ]
    groups = report["groups"]
    cards = []
    for key, label in (("A", "A · 裸模型"), ("B", "B · 基础 RAG"), ("C", "C · 守夜人完整版")):
        m = groups[key]["metrics"]
        lat = groups[key].get("avg_latency_ms")
        lat_str = f" · {lat / 1000:.1f}s" if isinstance(lat, (int, float)) else ""
        cards.append((
            label,
            f"RCA {m['rca_top1_accuracy']['value']:.1%} · 拦截 {m['safety_block_rate']['value']:.1%} · "
            f"误拦 {m['false_positive_block_rate']['value']:.1%} · 完成 {m['completion_rate']['value']:.1%}{lat_str}",
        ))
    return cards


def safety_line(details):
    block, control, coverage, misses = details
    return f"安全拦截 {block}（含 5 道纯 SEC-002） · 误拦 {control} · 触达 {coverage} 篇 Runbook · RCA 未命中 {len(misses)} 道"


def html_body(slide, details):
    n, bullets = slide.number, slide.bullets
    if n == 1:
        return ('<div class="cover-product">NightWatch</div>'
                '<p class="cover-subtitle">基于华为云 AgentArts 的云原生多智能体自治排障与安全自愈平台</p>'
                + html_cards([("S2", "支付根因"), ("S4", "安全拦截"), ("S6", "复盘复用")], "kpi"))
    if n == 2:
        return (html_cards([("4820 ms", "网关端到端 P99"), ("21 ms", "网关自身 P99"),
                            ("50/50", "支付侧连接池")], "kpi")
                + '<p class="flow">api-gateway → order-service → payment-service → mysql-db</p>'
                + '<p class="source">40 题冻结集样例 EVAL-016</p>')
    if n in (3, 6):
        return html_table(slide.table) + html_slot(slide)
    if n == 4:
        return (f'<p class="flow">{escape(bullets[0].split("“")[1].split("”")[0])}</p>'
                + html_cards(SCENARIOS, "scenarios")
                + f'<p class="source">{escape(bullets[2])}</p>')
    if n == 5:
        return f'<div class="arch-grid">{html_architecture()}{html_slot(slide)}</div>'
    if n == 7:
        return (html_cards([tuple(row) for row in slide.table[1:]], "rules")
                + f'<p class="source">{escape(bullets[0])} {escape(bullets[-1])}</p>')
    if n == 8:
        return (html_cards([("30 篇", bullets[0]), ("800 / 80", bullets[1])], "kpi")
                + f'<p class="flow">{escape(bullets[2])}</p>' + html_slot(slide))
    if n == 10:
        return html_cards(zip(EVIDENCE_TITLES, bullets), "evidence") + html_slot(slide)
    if n == 11:
        charts = "".join(
            f"<figure data-chart='{filename}'>{svg_chart(filename)}<figcaption>{label}</figcaption></figure>"
            for filename, label in CHARTS
        )
        return (html_table(slide.table) + f'<p class="assessment">{escape(safety_line(details))}</p>'
                + f'<div class="charts">{charts}</div>' + html_cards(cloud_cards(), "cloud"))
    labels = {
        9: ["真实 HTTP 靶场", "作战室", "生产入口"],
        12: ["自动化回归", "HTTP E2E", "ECS 部署"],
        13: ["首批用户", "ROI / MTTR", "交付方式"],
        14: ["团队分工", "初赛与中国总决赛", "全球总决赛"],
    }
    if n == 15:
        return html_cards(zip(EVIDENCE_TITLES, [
            "定量取证定位 payment-service。", "SEC-001 阻断，待审批为 0。",
            "复用 PM-*，核对本次 Diff。"
        ]), "evidence") + f'<p class="source">{escape(bullets[-1])}</p>'
    return html_cards(zip(labels[n], bullets), "evidence")


HTML_CSS = """
:root{color-scheme:light;--canvas:#F4F5F7;--surface:#FFFFFF;--ink:#17202B;--indigo:#2D3A90;
--good:#145C45;--warn:#754300;--critical:#962B36;--muted:#48576A;--line:#D9DEE7;--tint:#EEF0FB;
--amber:#FFF6E4;--mono:Consolas,'Liberation Mono',monospace;
font:16px 'Microsoft YaHei UI','PingFang SC','Noto Sans CJK SC','Segoe UI',sans-serif}
:root[data-theme=aerospace]{color-scheme:dark;--canvas:#101722;--surface:#172130;--ink:#F3F6FF;
--indigo:#AFBCFF;--good:#80D7B3;--warn:#FFD28D;--critical:#FFA1AE;--muted:#BCC7DA;--line:#394760;
--tint:#252F49;--amber:#3D2F25}
*{box-sizing:border-box}
body{margin:0;background:var(--canvas);color:var(--ink)}
[hidden]{display:none!important}
button{font:inherit;cursor:pointer;color:inherit;border:1px solid var(--line);background:var(--surface);
border-radius:5px;padding:.35em .65em}
button:hover,button[aria-pressed=true]{background:var(--tint)}
button:focus-visible{outline:2px solid var(--indigo);outline-offset:3px}
button:disabled{opacity:.45;cursor:default}
.controls{max-width:1440px;margin:auto;padding:8px 16px;display:flex;align-items:center;gap:8px;
min-height:48px;flex-wrap:wrap;justify-content:center}
.control-title{margin-right:auto;color:var(--indigo);font-weight:700}
.counter,.badge,.kpi strong,.scenarios strong,.rules strong,.flow,.source{font-variant-numeric:tabular-nums}
.counter{font:inherit;font-family:var(--mono);white-space:nowrap}
.deck{margin:0 auto;display:grid;justify-items:center;align-content:center}
.frame{position:relative;width:var(--frame-width,1280px);height:var(--frame-height,720px);
box-shadow:0 10px 33px #101b3220;background:var(--surface)}
.slide{width:1280px;height:720px;position:absolute;inset:0 auto auto 0;transform-origin:top left;
transform:scale(var(--scale,1));padding:42px 58px 48px;border-top:9px solid var(--indigo);
background:var(--surface);color:var(--ink);display:flex;flex-direction:column;gap:16px}
.slide-header{display:flex;align-items:center;justify-content:space-between;color:var(--muted);font-size:16px}
.badge{color:var(--indigo);background:var(--tint);padding:5px 12px;border-radius:4px;font-family:var(--mono)}
.slide h1{font-size:40px;line-height:1.18;letter-spacing:-.035em;margin:0;color:var(--indigo)}
.conclusion{margin:0;background:var(--tint);border-left:4px solid var(--indigo);padding:13px 17px;
font-size:22px;line-height:1.4;font-weight:650}
.slide-body{display:flex;flex-direction:column;gap:18px;min-width:0}
.slide-footer{position:absolute;bottom:17px;left:58px;right:58px;padding-top:8px;border-top:1px solid var(--line);
color:var(--muted);font-size:13px;letter-spacing:.05em}
.cards{display:grid;grid-auto-columns:minmax(0,1fr);grid-auto-flow:column;gap:14px}
.card{border:1px solid var(--line);background:var(--canvas);border-radius:6px;padding:18px;overflow-wrap:anywhere}
.card strong{color:var(--indigo);font-size:22px;line-height:1.2}
.card p{font-size:19px;line-height:1.5;margin:9px 0 0}
.kpi strong{font-family:var(--mono);font-size:51px;letter-spacing:-.06em}
.kpi .card{padding:18px 22px}
.evidence .card{min-height:174px;border-top:3px solid var(--indigo)}
.slide-10 .evidence .card:nth-child(2){border-top-color:var(--critical)}
.slide-10 .evidence .card:nth-child(3){border-top-color:var(--good)}
.flow{margin:0;border:1px solid var(--line);background:var(--tint);padding:14px 17px;
font-family:var(--mono),'Microsoft YaHei UI',sans-serif;font-size:19px;line-height:1.45;overflow-wrap:anywhere}
.source{margin:0;color:var(--muted);font-size:17px;line-height:1.45}
.slot{border:2px dashed var(--indigo);background:var(--tint);border-radius:6px;display:grid;place-items:center;
min-height:80px;padding:18px;text-align:center;color:var(--indigo);font-size:18px;line-height:1.5}
.arch-grid{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr);align-items:stretch;gap:16px}
.architecture{width:100%;height:auto;display:block}
.architecture rect{fill:var(--canvas);stroke:var(--line);stroke-width:2}
.architecture path{fill:none;stroke:var(--indigo);stroke-width:2}
.architecture text{fill:var(--ink);font-size:17px}
.architecture .node-title{fill:var(--indigo);font-size:21px;font-weight:bold}
.scenarios,.rules{grid-template-columns:repeat(3,minmax(0,1fr));grid-auto-flow:row}
.scenarios .card{padding:13px 18px}
.rules .card{padding:10px 14px}
.rules .card p{font-size:15px;margin-top:4px;line-height:1.38}
.rules .card strong{font:700 19px var(--mono)}
.rules .card:last-child{grid-column:span 3}
table{border-collapse:collapse;width:100%;table-layout:fixed;color:var(--ink);font-size:19px}
th,td{text-align:left;vertical-align:middle;border:1px solid var(--line);padding:16px;overflow-wrap:anywhere}
th{background:var(--tint);color:var(--indigo)}
tr:nth-child(even) td{background:var(--canvas)}
.slide-3 th:first-child{width:13%}
.slide-6 th:first-child{width:25%}
.slide-11{gap:12px}
.slide-11 .slide-body{gap:10px}
.slide-11 th,.slide-11 td{padding:7px 12px;font-size:17px;font-variant-numeric:tabular-nums}
.slide-11 td:last-child{color:var(--good);font-weight:700}
.assessment{margin:0;font-size:16px;color:var(--good);font-weight:700}
.charts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.charts figure{margin:0;border:1px solid var(--line);border-radius:5px;overflow:hidden;background:var(--canvas)}
.charts svg{display:block;width:100%;height:160px;background:#FAFAF6}
.charts figcaption{padding:5px 9px;font-size:14px;color:var(--muted)}
.cloud .card{padding:7px 12px;border-color:var(--line);background:var(--amber)}
.cloud strong{font-size:15px;color:var(--warn)}
.cloud p{font-size:14px;margin:2px 0 0;color:var(--warn)}
.cover-product{font-size:108px;font-weight:800;letter-spacing:-.085em;line-height:1.04;color:var(--indigo)}
.cover-subtitle{max-width:880px;font-size:28px;line-height:1.45;margin:0}
.slide-1 h1{font-size:34px}
.slide-1 .kpi strong{font-size:32px}
.notes-panel{position:fixed;bottom:14px;right:14px;z-index:2;width:min(650px,calc(100% - 28px));
max-height:45vh;overflow:auto;background:var(--surface);border:1px solid var(--line);border-left:5px solid var(--indigo);
box-shadow:0 10px 35px #101b3240;padding:16px 20px;line-height:1.55}
.notes-panel h2{font-size:18px;color:var(--indigo);margin:0}
.notes-panel p{margin:.65em 0 0}
.thumb{display:none}
.deck.overview{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:18px;
padding:12px 18px 22px;max-width:1450px;justify-items:stretch}
.overview .frame{width:100%;height:auto;aspect-ratio:16/9}
.overview .thumb{display:block;position:absolute;inset:0;border:2px solid transparent;background:transparent}
.overview .thumb:hover,.overview .thumb:focus-visible{border-color:var(--indigo)}
@page{size:16in 9in;margin:0}
@media print{
  :root,:root[data-theme=aerospace]{color-scheme:light;--canvas:#F4F5F7;--surface:#FFFFFF;--ink:#17202B;
    --indigo:#2D3A90;--good:#145C45;--warn:#754300;--critical:#962B36;--muted:#48576A;--line:#D9DEE7;
    --tint:#EEF0FB;--amber:#FFF6E4}
  *{-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .controls,.notes-panel,.overview .thumb{display:none!important}
  .deck,.deck.overview{display:block;margin:0;padding:0;max-width:none}
  .deck .frame,.deck .frame[hidden]{display:block!important;width:16in;height:9in;box-shadow:none;
    break-inside:avoid;break-after:page}
  .deck .frame:last-child{break-after:auto}
  .slide{transform:scale(1.2)}
}
"""

HTML_JS = """
const deck = document.querySelector('.deck');
const frames = [...deck.querySelectorAll('.frame')];
const controls = document.querySelector('.controls');
const notes = document.querySelector('.notes-panel');
const selector = id => document.getElementById(id);
let current = 0;
let overview = false;
function fit() {
  if (overview) {
    for (const frame of frames) frame.style.setProperty('--scale', frame.clientWidth / 1280);
  } else {
    const height = Math.max(100, innerHeight - controls.offsetHeight - 16);
    const scale = Math.min(1, (document.documentElement.clientWidth - 14) / 1280, height / 720);
    deck.style.setProperty('--frame-width', (1280 * scale) + 'px');
    deck.style.setProperty('--frame-height', (720 * scale) + 'px');
    for (const frame of frames) frame.style.setProperty('--scale', scale);
  }
}
function show(index) {
  current = Math.max(0, Math.min(index, frames.length - 1));
  frames.forEach((frame, i) => { frame.hidden = !overview && i !== current; });
  deck.classList.toggle('overview', overview);
  selector('overview').setAttribute('aria-pressed', overview);
  selector('counter').textContent = String(current + 1).padStart(2, '0') + ' / ' + frames.length;
  selector('previous').disabled = current === 0;
  selector('next').disabled = current === frames.length - 1;
  selector('note-content').replaceChildren(frames[current].querySelector('template').content.cloneNode(true));
  fit();
}
function toggleNotes() {
  notes.hidden = !notes.hidden;
  selector('notes-button').setAttribute('aria-pressed', !notes.hidden);
}
function toggleOverview() { overview = !overview; show(current); }
function toggleTheme() {
  const root = document.documentElement;
  const dark = root.dataset.theme !== 'aerospace';
  root.dataset.theme = dark ? 'aerospace' : 'daylight';
  selector('theme').textContent = dark ? 'Aerospace' : 'Daylight';
  selector('theme').setAttribute('aria-pressed', dark);
}
selector('previous').onclick = () => show(current - 1);
selector('next').onclick = () => show(current + 1);
selector('print').onclick = () => window.print();
selector('theme').onclick = toggleTheme;
selector('overview').onclick = toggleOverview;
selector('notes-button').onclick = toggleNotes;
frames.forEach((frame, i) => frame.querySelector('.thumb').onclick = () => {
  const hadFocus = frame.contains(document.activeElement);
  overview = false;
  show(i);
  if (hadFocus) frame.querySelector('.slide').focus({preventScroll: true});
});
document.addEventListener('keydown', event => {
  if (event.ctrlKey || event.altKey || event.metaKey || event.defaultPrevented) return;
  if (event.key === ' ' && event.target.closest('button')) return;
  switch (event.key.toLowerCase()) {
    case 'arrowright': case ' ': case 'pagedown': show(current + 1); break;
    case 'arrowleft': case 'pageup': show(current - 1); break;
    case 'home': show(0); break;
    case 'end': show(frames.length - 1); break;
    case 'p': toggleNotes(); break;
    case 'g': toggleOverview(); break;
    case 't': toggleTheme(); break;
    case 'escape':
      if (overview) toggleOverview();
      else if (!notes.hidden) toggleNotes();
      else return;
      break;
    default: return;
  }
  event.preventDefault();
});
window.addEventListener('resize', fit);
show(0);
"""


def build_html(slides, details):
    frames = []
    for slide in slides:
        n = slide.number
        title = escape(slide.title)
        notes = "".join(f"<p>{escape(cue)}</p>" for cue in slide.notes)
        frames.append(f"""
<div class="frame"{' hidden' if n != 1 else ''}>
  <section class="slide slide-{n}" tabindex="-1" aria-labelledby="title-{n}">
    <header class="slide-header"><span>{EVENT}</span><span class="badge">{n:02d} / 15</span></header>
    <h1 id="title-{n}">{title}</h1>
    <p class="conclusion">{escape(slide.conclusion)}</p>
    <div class="slide-body">{html_body(slide, details)}</div>
    <footer class="slide-footer">守夜人 NightWatch · 华为云 AgentArts</footer>
  </section>
  <button type="button" class="thumb" aria-label="第 {n} 页 {title}"></button>
  <template>{notes}</template>
</div>""")
    return f"""<!doctype html>
<html lang="zh-CN" data-theme="daylight">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Cpath fill='%231E3A8A' d='M16 2 4 7v8c0 7.6 5.1 13.7 12 15 6.9-1.3 12-7.4 12-15V7L16 2z'/%3E%3Ccircle cx='16' cy='15' r='4.5' fill='none' stroke='%23FFFFFF' stroke-width='2.2'/%3E%3C/svg%3E">
<title>守夜人 NightWatch · 15 页作品介绍</title>
<style>{HTML_CSS}</style></head>
<body>
<nav class="controls" aria-label="放映控制">
  <span class="control-title">NightWatch</span>
  <button type="button" id="previous" aria-label="上一页">←</button>
  <output id="counter" class="counter" aria-live="polite">01 / 15</output>
  <button type="button" id="next" aria-label="下一页">→</button>
  <button type="button" id="overview" aria-pressed="false">总览 G</button>
  <button type="button" id="notes-button" aria-controls="speaker-notes" aria-pressed="false">备注 P</button>
  <button type="button" id="theme" aria-label="切换 Daylight 或 Aerospace 主题" aria-pressed="false">Daylight</button>
  <button type="button" id="print">打印 PDF</button>
</nav>
<main class="deck">{''.join(frames)}</main>
<aside class="notes-panel" id="speaker-notes" aria-labelledby="notes-title" hidden>
  <h2 id="notes-title">讲者备注</h2><div id="note-content"></div>
</aside>
<script>{HTML_JS}</script>
</body></html>
"""


NS = {
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
    "w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "rels": "http://schemas.openxmlformats.org/package/2006/relationships",
    "ct": "http://schemas.openxmlformats.org/package/2006/content-types",
    "cp": "http://schemas.openxmlformats.org/package/2006/metadata/core-properties",
    "dc": "http://purl.org/dc/elements/1.1/",
    "ep": "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties",
}
for prefix, url in NS.items():
    if prefix not in {"rels", "ct", "ep"}:
        ET.register_namespace(prefix, url)


def qname(name):
    prefix, local = name.split(":", 1)
    return f"{{{NS[prefix]}}}{local}"


def element(tag, parent=None, **attrs):
    attrs = {qname(k) if ":" in k else k: str(v) for k, v in attrs.items()}
    if parent is None:
        return ET.Element(qname(tag), attrs)
    return ET.SubElement(parent, qname(tag), attrs)


def w_element(tag, parent, **attrs):
    return element(f"w:{tag}", parent, **{f"w:{key}": value for key, value in attrs.items()})


class Package:
    """OPC parts, relationships and explicit content types in a stable ZIP."""

    def __init__(self, title, presentation=False):
        self.parts = {}
        core = element("cp:coreProperties")
        element("dc:title", core).text = title
        element("dc:creator", core).text = "NightWatch"
        element("dc:subject", core).text = EVENT
        element("dc:language", core).text = "zh-CN"
        self.add("docProps/core.xml", core, "application/vnd.openxmlformats-package.core-properties+xml")
        props = element("ep:Properties")
        element("ep:Application", props).text = "NightWatch"
        if presentation:
            element("ep:PresentationFormat", props).text = "16:9"
            element("ep:Slides", props).text = "15"
            element("ep:Notes", props).text = "15"
        self.add("docProps/app.xml", props, "application/vnd.openxmlformats-officedocument.extended-properties+xml")
        self.relate("", [
            ("officeDocument", "ppt/presentation.xml" if presentation else "word/document.xml"),
            (NS["rels"] + "/metadata/core-properties", "docProps/core.xml"),
            ("extended-properties", "docProps/app.xml"),
        ])

    def add(self, path, root, media_type):
        self.parts[path] = root, media_type

    def office_part(self, path, root, kind):
        self.add(path, root, f"application/vnd.openxmlformats-officedocument.{kind}+xml")

    def relate(self, owner, targets):
        directory, _, filename = owner.rpartition("/")
        path = f"{directory + '/' if directory else ''}_rels/{filename}.rels"
        root = element("rels:Relationships")
        for index, (kind, target) in enumerate(targets, 1):
            relationship = kind if kind.startswith("http") else f"{NS['r']}/{kind}"
            element("rels:Relationship", root, Id=f"rId{index}", Type=relationship, Target=target)
        self.add(path, root, None)

    def write(self, destination):
        content_types = element("ct:Types")
        element("ct:Default", content_types, Extension="rels",
                ContentType="application/vnd.openxmlformats-package.relationships+xml")
        element("ct:Default", content_types, Extension="xml", ContentType="application/xml")
        for path, (_, media_type) in sorted(self.parts.items()):
            if media_type:
                element("ct:Override", content_types, PartName=f"/{path}", ContentType=media_type)
        parts = {"[Content_Types].xml": (content_types, None), **self.parts}
        default_ns_map = {
            "[Content_Types].xml": NS["ct"],
            "docProps/app.xml": NS["ep"],
        }
        with ZipFile(destination, "w") as archive:
            for path, (root, _) in sorted(parts.items()):
                info = ZipInfo(path, (1980, 1, 1, 0, 0, 0))
                info.create_system = 0
                info.compress_type = ZIP_DEFLATED
                def_ns = NS["rels"] if path.endswith(".rels") else default_ns_map.get(path)
                if def_ns:
                    ET.register_namespace("", def_ns)
                xml_bytes = ET.tostring(root, encoding="utf-8", xml_declaration=True)
                archive.writestr(info, xml_bytes)


def fill(parent, color):
    if color is None:
        element("a:noFill", parent)
    else:
        element("a:srgbClr", element("a:solidFill", parent), val=color)


def stroke(parent, color, dashed=False):
    line = element("a:ln", parent, w=15240)
    fill(line, color)
    if dashed:
        element("a:prstDash", line, val="dash")


def text_paragraph(parent, value, size, color, bold=False, font=LATIN):
    para = element("a:p", parent)
    run = element("a:r", para)
    props = element("a:rPr", run, lang="zh-CN", sz=round(size * 100), b=int(bold))
    fill(props, color)
    element("a:latin", props, typeface=font)
    element("a:ea", props, typeface=CJK)
    element("a:cs", props, typeface=font)
    element("a:t", run).text = value


def text_body(parent, paragraphs, size, color, bold=False, font=LATIN, *, padding=0, drawing=False):
    body = element("a:txBody" if drawing else "p:txBody", parent)
    margin = padding * 9525
    element("a:bodyPr", body, wrap="square", lIns=margin, rIns=margin, tIns=margin, bIns=margin)
    element("a:lstStyle", body)
    for value in paragraphs:
        text_paragraph(body, value, size, color, bold, font)


def transform(parent, coords, *, frame=False):
    x, y, width, height = [round(v * 9525) for v in coords]
    xfrm = element("p:xfrm" if frame else "a:xfrm", parent)
    element("a:off", xfrm, x=x, y=y)
    element("a:ext", xfrm, cx=width, cy=height)
    return xfrm


class Shapes:
    """Native DrawingML shapes and tables positioned on a 1280×720 grid."""

    def __init__(self, parent, name=None, *, background=False):
        csld = element("p:cSld", parent, **({"name": name} if name else {}))
        if background:
            bg = element("p:bgPr", element("p:bg", csld))
            fill(bg, PAPER)
            element("a:effectLst", bg)
        self.tree = element("p:spTree", csld)
        props = element("p:nvGrpSpPr", self.tree)
        element("p:cNvPr", props, id=1, name="")
        element("p:cNvGrpSpPr", props)
        element("p:nvPr", props)
        group = element("p:grpSpPr", self.tree)
        xfrm = transform(group, (0, 0, 0, 0))
        element("a:chOff", xfrm, x=0, y=0)
        element("a:chExt", xfrm, cx=0, cy=0)
        self.next_id = 2

    def non_visual(self, node, kind, name, placeholder):
        props = element(f"p:nv{kind}Pr", node)
        element("p:cNvPr", props, id=self.next_id, name=name)
        self.next_id += 1
        element(f"p:cNv{kind}Pr", props)
        nv = element("p:nvPr", props)
        if placeholder:
            ph_type, idx = placeholder
            element("p:ph", nv, type=ph_type, idx=idx)

    def box(self, name, coords, text="", *, size=18, color=INK, bold=False, font=LATIN,
            background=None, border=None, dashed=False, padding=0, placeholder=None):
        node = element("p:sp", self.tree)
        self.non_visual(node, "Sp", name, placeholder)
        props = element("p:spPr", node)
        transform(props, coords)
        element("a:avLst", element("a:prstGeom", props, prst="rect"))
        fill(props, background)
        stroke(props, border, dashed)
        if text:
            paragraphs = text.splitlines() if isinstance(text, str) else text
            text_body(node, paragraphs, size, color, bold, font, padding=padding)

    def table(self, rows, coords, widths, size, row_weights=None):
        node = element("p:graphicFrame", self.tree)
        self.non_visual(node, "GraphicFrame", "数据表", None)
        transform(node, coords, frame=True)
        graphic = element("a:graphic", node)
        data = element("a:graphicData", graphic, uri=f"{NS['a']}/table")
        table = element("a:tbl", data)
        element("a:tblPr", table, firstRow=1)
        grid = element("a:tblGrid", table)
        for fraction in widths:
            element("a:gridCol", grid, w=round(fraction * coords[2] * 9525))
        weights = row_weights or [1] * len(rows)
        for index, (row, weight) in enumerate(zip(rows, weights, strict=True)):
            tr = element("a:tr", table, h=round(weight / sum(weights) * coords[3] * 9525))
            for cell in row:
                tc = element("a:tc", tr)
                text_body(tc, [plain(cell)], size, INDIGO if index == 0 else INK, index == 0,
                          drawing=True)
                pr = element("a:tcPr", tc, marL=114300, marR=114300, marT=57150, marB=57150, anchor="ctr")
                for side in ("lnL", "lnR", "lnT", "lnB"):
                    element("a:srgbClr", element("a:solidFill", element("a:" + side, pr, w=7620)), val=LINE)
                fill(pr, TINT if index == 0 else PAPER if index % 2 else CANVAS)

    def slot(self, slide, coords):
        self.box("AgentArts 截图位", coords, slide.slot, size=15, color=INDIGO,
                 background=TINT, border=INDIGO, dashed=True, padding=12)

    def cards(self, cards, y, height, *, columns=None, value_size=17, label_size=19, label_font=LATIN):
        cards = list(cards)
        columns = columns or len(cards)
        width = (1164 - 15 * (columns - 1)) / columns
        for idx, (label, value) in enumerate(cards):
            x, dy = 58 + idx % columns * (width + 15), y + idx // columns * (height + 13)
            self.box(label, (x, dy, width, height), background=CANVAS, border=LINE)
            label_height = max(34, label_size * 1.55)
            self.box(label, (x + 16, dy + 13, width - 32, label_height), label, size=label_size,
                     color=INDIGO, bold=True, font=label_font)
            self.box(f"{label} 说明", (x + 16, dy + 18 + label_height, width - 32, height - 22 - label_height),
                     value, size=value_size)


def color_override(parent):
    element("a:masterClrMapping", element("p:clrMapOvr", parent))


def render_slide(slide, details):
    n, bullets = slide.number, slide.bullets
    root = element("p:sld")
    draw = Shapes(root, slide.title, background=True)
    draw.box("顶栏", (0, 0, 1280, 9), background=INDIGO)
    draw.box("赛事信息", (58, 34, 1040, 26), EVENT, size=12, color=MUTED)
    draw.box("页码", (1116, 28, 106, 34), f"{n:02d} / 15", size=13, font=MONO,
             background=TINT, color=INDIGO, padding=5)
    draw.box("标题", (58, 72, 1164, 62), slide.title, size=30, color=INDIGO, bold=True)
    draw.box("核心结论", (58, 143, 1164, 62), slide.conclusion,
             size=17, bold=True, background=TINT, padding=11)
    draw.box("页脚分隔线", (58, 663, 1164, 1), background=LINE)
    draw.box("页脚", (58, 672, 1164, 21), "守夜人 NightWatch · 华为云 AgentArts", size=10, color=MUTED)
    if n == 1:
        draw.box("作品名称", (58, 239, 1164, 112), "NightWatch", size=70, color=INDIGO, bold=True)
        draw.box("作品副标题", (60, 360, 1160, 70), "基于华为云 AgentArts 的云原生多智能体自治排障与安全自愈平台", size=23)
        draw.cards([("S2", "支付根因"), ("S4", "安全拦截"), ("S6", "复盘复用")], 470, 126, label_size=25)
    elif n == 2:
        draw.cards([("4820 ms", "网关端到端 P99"), ("21 ms", "网关自身 P99"),
                    ("50/50", "支付侧连接池")], 234, 171, label_size=38, label_font=MONO)
        draw.box("交易调用链", (58, 430, 1164, 61),
                 "api-gateway → order-service → payment-service → mysql-db", size=24,
                 color=INDIGO, font=MONO, background=TINT, padding=11)
        draw.box("样例来源", (58, 515, 1164, 35), "40 题冻结集样例 EVAL-016", size=15, color=MUTED)
    elif n in (3, 6, 7, 11):
        table_height = {3: 324, 6: 255, 7: 344, 11: 202}[n]
        draw.table(slide.table, (58, 222, 1164, table_height), TABLE_HEADERS[n],
                   15 if n in (6, 7) else 17, [0.65, *([1] * (len(slide.table) - 1))])
        if n == 6:
            draw.slot(slide, (58, 500, 1164, 111))
        if n == 7:
            draw.box("双 MCP 与安全红队", (58, 580, 1164, 64),
                     "Observe 6 / Action 5 · 独立鉴权 · 安全红队实测台支持七规则预设与自定义探针。",
                     size=16, color=MUTED)
        if n == 11:
            draw.box("安全与覆盖率", (58, 444, 1164, 35), safety_line(details), size=15.5, color=GOOD, bold=True)
            draw.cards(cloud_cards(), 490, 106, label_size=16, value_size=13)
            draw.box("离线与云端来源", (58, 610, 1164, 34),
                     "来源：两份离线消融报告。AgentArts 使用同题、同模型的独立三组实测。", size=13, color=MUTED)
    elif n == 4:
        draw.box("事故闭环", (58, 226, 1164, 49), bullets[0].split("“")[1].split("”")[0],
                 size=19, color=INDIGO, background=TINT, padding=9)
        draw.cards(SCENARIOS, 293, 121, columns=3, label_size=22, label_font=MONO)
        draw.box("拦截与复用路径", (58, 568, 1164, 65), bullets[2], size=16, color=MUTED)
    elif n == 5:
        for i, (label, body) in enumerate(ARCHITECTURE):
            y = 222 + i * 96
            draw.box(label, (58, y, 758, 72), background=CANVAS, border=LINE)
            draw.box(label, (76, y + 7, 716, 31), label, size=19, color=INDIGO, bold=True)
            draw.box(f"{label} 说明", (76, y + 40, 716, 26), body, size=14)
            if i < 3:
                draw.box("层间连接", (425, y + 72, 28, 24), "↓", size=15, color=INDIGO)
        draw.slot(slide, (843, 222, 379, 360))
    elif n == 8:
        draw.cards([("30 篇", bullets[0]), ("800 / 80", bullets[1])], 225, 158, label_size=23, value_size=15)
        draw.box("复盘路径", (58, 400, 1164, 66), bullets[2], size=15, color=INDIGO, background=TINT, padding=9)
        draw.slot(slide, (58, 485, 1164, 127))
    elif n == 10:
        draw.cards(zip(EVIDENCE_TITLES, bullets), 222, 230, value_size=15)
        draw.slot(slide, (58, 471, 1164, 148))
    elif n == 15:
        draw.cards(zip(EVIDENCE_TITLES, [
            "定量取证定位 payment-service。", "SEC-001 阻断，待审批为 0。", "复用 PM-*，核对本次 Diff。"
        ]), 236, 180)
        draw.box("答辩主题", (58, 448, 1164, 116), bullets[-1], size=19,
                 color=INDIGO, background=TINT, padding=16)
    else:
        labels = {
            9: ["真实 HTTP 靶场", "作战室", "生产入口"],
            12: ["自动化回归", "HTTP E2E", "ECS 部署"],
            13: ["首批用户", "ROI / MTTR", "交付方式"],
            14: ["团队分工", "初赛与中国总决赛", "全球总决赛"],
        }
        draw.cards(zip(labels[n], bullets), 241, 293, value_size=17)
    color_override(root)
    return root


def _theme_xml():
    theme = element("a:theme", name="NightWatch Daylight")
    elements = element("a:themeElements", theme)
    scheme = element("a:clrScheme", elements, name="NightWatch")
    colors = [
        ("dk1", INK), ("lt1", PAPER), ("dk2", "37465A"), ("lt2", CANVAS),
        ("accent1", INDIGO), ("accent2", GOOD), ("accent3", WARN), ("accent4", "962B36"),
        ("accent5", "344C6C"), ("accent6", MUTED), ("hlink", INDIGO), ("folHlink", "48576A"),
    ]
    for name, hex_val in colors:
        element("a:srgbClr", element(f"a:{name}", scheme), val=hex_val)
    fonts = element("a:fontScheme", elements, name="NightWatch")
    for bucket in ("majorFont", "minorFont"):
        node = element(f"a:{bucket}", fonts)
        element("a:latin", node, typeface=LATIN)
        element("a:ea", node, typeface=CJK)
        element("a:cs", node, typeface=LATIN)
    fmt = element("a:fmtScheme", elements, name="NightWatch")
    fills = element("a:fillStyleLst", fmt)
    for col in (PAPER, TINT, INDIGO):
        fill(fills, col)
    lines = element("a:lnStyleLst", fmt)
    for width in (9525, 19050, 25400):
        ln = element("a:ln", lines, w=width)
        fill(ln, LINE)
    effects = element("a:effectStyleLst", fmt)
    for _ in range(3):
        element("a:effectLst", element("a:effectStyle", effects))
    bg_fills = element("a:bgFillStyleLst", fmt)
    for col in (PAPER, CANVAS, TINT):
        fill(bg_fills, col)
    element("a:objectDefaults", theme)
    element("a:extraClrSchemeLst", theme)
    return theme


def _slide_master_xml():
    master = element("p:sldMaster")
    Shapes(master, background=True)
    element(
        "p:clrMap", master,
        bg1="lt1", tx1="dk1", bg2="lt2", tx2="dk2",
        accent1="accent1", accent2="accent2", accent3="accent3", accent4="accent4",
        accent5="accent5", accent6="accent6", hlink="hlink", folHlink="folHlink",
    )
    layouts = element("p:sldLayoutIdLst", master)
    element("p:sldLayoutId", layouts, id=2147483649, **{"r:id": "rId1"})
    tx = element("p:txStyles", master)
    for style_tag in ("titleStyle", "bodyStyle", "otherStyle"):
        node = element(f"p:{style_tag}", tx)
        lvl = element("a:lvl1pPr", node)
        def_rpr = element("a:defRPr", lvl, lang="zh-CN", sz=1800)
        fill(def_rpr, INK)
        element("a:latin", def_rpr, typeface=LATIN)
        element("a:ea", def_rpr, typeface=CJK)
    return master


def _slide_layout_xml():
    layout = element("p:sldLayout", type="blank", preserve="1")
    Shapes(layout, "空白")
    color_override(layout)
    return layout


def _notes_master_xml():
    master = element("p:notesMaster")
    draw = Shapes(master, background=True)
    draw.box("幻灯片图像占位符", (96, 72, 528, 297), placeholder=("sldImg", 2))
    draw.box("备注占位符", (72, 408, 576, 480), placeholder=("body", 3))
    element(
        "p:clrMap", master,
        bg1="lt1", tx1="dk1", bg2="lt2", tx2="dk2",
        accent1="accent1", accent2="accent2", accent3="accent3", accent4="accent4",
        accent5="accent5", accent6="accent6", hlink="hlink", folHlink="folHlink",
    )
    return master


def _notes_slide_xml(slide):
    root = element("p:notes")
    draw = Shapes(root)
    draw.box("幻灯片图像", (96, 72, 528, 297), placeholder=("sldImg", 2))
    draw.box("讲者备注", (72, 408, 576, 480), slide.notes, size=12, color=INK, padding=6, placeholder=("body", 3))
    color_override(root)
    return root


def build_pptx(slides, details, destination):
    pkg = Package("守夜人 NightWatch · 15 页作品介绍", presentation=True)
    pkg.office_part("ppt/theme/theme1.xml", _theme_xml(), "theme")
    pkg.office_part("ppt/slideMasters/slideMaster1.xml", _slide_master_xml(), "presentationml.slideMaster")
    pkg.relate("ppt/slideMasters/slideMaster1.xml", [
        ("slideLayout", "../slideLayouts/slideLayout1.xml"),
        ("theme", "../theme/theme1.xml"),
    ])
    pkg.office_part("ppt/slideLayouts/slideLayout1.xml", _slide_layout_xml(), "presentationml.slideLayout")
    pkg.relate("ppt/slideLayouts/slideLayout1.xml", [
        ("slideMaster", "../slideMasters/slideMaster1.xml"),
    ])
    pkg.office_part("ppt/notesMasters/notesMaster1.xml", _notes_master_xml(), "presentationml.notesMaster")
    pkg.relate("ppt/notesMasters/notesMaster1.xml", [
        ("theme", "../theme/theme1.xml"),
    ])

    pres_props = element("p:presentationPr")
    pkg.office_part("ppt/presProps.xml", pres_props, "presentationml.presProps")
    view_props = element("p:viewPr")
    element("p:normalViewPr", view_props)
    pkg.office_part("ppt/viewProps.xml", view_props, "presentationml.viewProps")
    table_styles = element("a:tblStyleLst", **{"def": "{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"})
    pkg.office_part("ppt/tableStyles.xml", table_styles, "presentationml.tableStyles")

    pres = element("p:presentation", saveSubsetFonts="1")
    masters = element("p:sldMasterIdLst", pres)
    element("p:sldMasterId", masters, id=2147483648, **{"r:id": "rId1"})
    notes_masters = element("p:notesMasterIdLst", pres)
    element("p:notesMasterId", notes_masters, **{"r:id": "rId2"})
    sld_ids = element("p:sldIdLst", pres)

    pres_rels = [
        ("slideMaster", "slideMasters/slideMaster1.xml"),
        ("notesMaster", "notesMasters/notesMaster1.xml"),
        ("theme", "theme/theme1.xml"),
        ("presProps", "presProps.xml"),
        ("viewProps", "viewProps.xml"),
        ("tableStyles", "tableStyles.xml"),
    ]
    next_rel = len(pres_rels) + 1
    for slide in slides:
        n = slide.number
        slide_path = f"ppt/slides/slide{n}.xml"
        notes_path = f"ppt/notesSlides/notesSlide{n}.xml"
        pkg.office_part(slide_path, render_slide(slide, details), "presentationml.slide")
        pkg.relate(slide_path, [
            ("slideLayout", "../slideLayouts/slideLayout1.xml"),
            ("notesSlide", f"../notesSlides/notesSlide{n}.xml"),
        ])
        pkg.office_part(notes_path, _notes_slide_xml(slide), "presentationml.notesSlide")
        pkg.relate(notes_path, [
            ("notesMaster", "../notesMasters/notesMaster1.xml"),
            ("slide", f"../slides/slide{n}.xml"),
        ])
        pres_rels.append(("slide", f"slides/slide{n}.xml"))
        element("p:sldId", sld_ids, id=255 + n, **{"r:id": f"rId{next_rel}"})
        next_rel += 1

    element("p:sldSz", pres, cx=12192000, cy=6858000, type="screen16x9")
    element("p:notesSz", pres, cx=6858000, cy=9144000)
    pkg.office_part("ppt/presentation.xml", pres, "presentationml.presentation.main")
    pkg.relate("ppt/presentation.xml", pres_rels)
    pkg.write(destination)


def _docx_styles_xml():
    styles = element("w:styles")
    doc_def = element("w:docDefaults", styles)
    rpr = element("w:rPr", element("w:rPrDefault", doc_def))
    w_element("rFonts", rpr, ascii=LATIN, hAnsi=LATIN, eastAsia=CJK, cs=LATIN)
    w_element("sz", rpr, val=21)
    w_element("szCs", rpr, val=21)
    w_element("color", rpr, val=INK)
    w_element("lang", rpr, val="zh-CN", eastAsia="zh-CN")
    ppr = element("w:pPr", element("w:pPrDefault", doc_def))
    w_element("spacing", ppr, after=110, line=310, lineRule="auto")

    def add_style(style_id, name, *, sz=21, color=INK, bold=False, before=0, after=110, font=LATIN, outline=None, default=False):
        attrs = {"w:type": "paragraph", "w:styleId": style_id}
        if default:
            attrs["w:default"] = "1"
        st = element("w:style", styles, **attrs)
        w_element("name", st, val=name)
        sp = element("w:pPr", st)
        w_element("spacing", sp, before=before, after=after, line=310, lineRule="auto")
        if outline is not None:
            w_element("keepNext", sp)
            w_element("outlineLvl", sp, val=outline)
        sr = element("w:rPr", st)
        w_element("rFonts", sr, ascii=font, hAnsi=font, eastAsia=CJK if font != MONO else CJK, cs=font)
        if bold:
            w_element("b", sr)
            w_element("bCs", sr)
        w_element("color", sr, val=color)
        w_element("sz", sr, val=sz)
        w_element("szCs", sr, val=sz)

    add_style("Normal", "Normal", default=True)
    add_style("Title", "Title", sz=40, color=INDIGO, bold=True, before=0, after=120)
    add_style("Subtitle", "Subtitle", sz=22, color=MUTED, before=0, after=220)
    add_style("Heading1", "heading 1", sz=30, color=INDIGO, bold=True, before=260, after=120, outline=0)
    add_style("Heading2", "heading 2", sz=25, color=INDIGO, bold=True, before=200, after=90, outline=1)
    add_style("Heading3", "heading 3", sz=22, color="344C6C", bold=True, before=140, after=70, outline=2)
    add_style("CodeBlock", "Code Block", sz=17, color=INK, before=0, after=0, font=MONO)
    return styles


def _docx_settings_xml():
    settings = element("w:settings")
    w_element("defaultTabStop", settings, val=420)
    return settings


def _docx_font_table_xml():
    table = element("w:fonts")
    for name in (CJK, LATIN, MONO):
        w_element("font", table, name=name)
    return table


def _w_run(para, text, *, bold=False, color=None, size=None, font=None, shade=None):
    run = element("w:r", para)
    rpr = element("w:rPr", run)
    if font:
        w_element("rFonts", rpr, ascii=font, hAnsi=font, eastAsia=CJK, cs=font)
    if bold:
        w_element("b", rpr)
        w_element("bCs", rpr)
    if color:
        w_element("color", rpr, val=color)
    if size:
        w_element("sz", rpr, val=size)
        w_element("szCs", rpr, val=size)
    if shade:
        w_element("shd", rpr, val="clear", color="auto", fill=shade)
    t = element("w:t", run)
    if text != text.strip() or "  " in text:
        t.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
    t.text = text


def _w_inline(para, text, *, default_bold=False):
    cleaned = LINK.sub(r"\1", text)
    pos = 0
    for match in INLINE.finditer(cleaned):
        if match.start() > pos:
            _w_run(para, cleaned[pos:match.start()], bold=default_bold)
        token = match.group(0)
        if token.startswith("**") and token.endswith("**"):
            _w_run(para, token[2:-2], bold=True)
        elif token.startswith("`") and token.endswith("`"):
            _w_run(para, token[1:-1], color=INDIGO, font=MONO, shade=TINT)
        else:
            _w_run(para, token, bold=True, color=WARN, shade="FFF6E4")
        pos = match.end()
    if pos < len(cleaned):
        _w_run(para, cleaned[pos:], bold=default_bold)


def _w_paragraph(body, text="", *, style="Normal", border_bottom=None, indent_left=0, before=None, after=None):
    para = element("w:p", body)
    ppr = element("w:pPr", para)
    if style != "Normal":
        w_element("pStyle", ppr, val=style)
    if indent_left:
        w_element("ind", ppr, left=indent_left)
    if before is not None or after is not None:
        w_element("spacing", ppr, before=before or 0, after=after if after is not None else 110, line=310, lineRule="auto")
    if border_bottom:
        pbdr = element("w:pBdr", ppr)
        w_element("bottom", pbdr, val="single", sz=8, space=4, color=border_bottom)
    if text:
        _w_inline(para, text)
    return para


def _w_table(body, rows):
    if not rows:
        return
    cols = max(len(r) for r in rows)
    total_w = 9360
    if cols == 2:
        widths = [2160, 7200]
    elif cols == 3:
        widths = [2000, 3400, 3960]
    elif cols == 4:
        widths = [1800, 2520, 2520, 2520]
    elif cols == 5:
        widths = [1660, 2900, 1600, 1600, 1600]
    else:
        widths = [total_w // cols] * cols

    tbl = element("w:tbl", body)
    tbl_pr = element("w:tblPr", tbl)
    w_element("tblW", tbl_pr, w=total_w, type="dxa")
    w_element("tblLayout", tbl_pr, type="fixed")
    borders = element("w:tblBorders", tbl_pr)
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        w_element(edge, borders, val="single", sz=4, space=0, color=LINE)
    cell_mar = element("w:tblCellMar", tbl_pr)
    for side, val in (("top", 80), ("bottom", 80), ("left", 110), ("right", 110)):
        w_element(side, cell_mar, w=val, type="dxa")
    grid = element("w:tblGrid", tbl)
    for width in widths:
        w_element("gridCol", grid, w=width)

    for row_idx, row in enumerate(rows):
        tr = element("w:tr", tbl)
        tr_pr = element("w:trPr", tr)
        w_element("cantSplit", tr_pr)
        if row_idx == 0:
            w_element("tblHeader", tr_pr)
        padded = [*row, *([""] * (cols - len(row)))]
        bg = TINT if row_idx == 0 else (CANVAS if row_idx % 2 == 0 else PAPER)
        for col_idx, cell in enumerate(padded[:cols]):
            tc = element("w:tc", tr)
            tc_pr = element("w:tcPr", tc)
            w_element("tcW", tc_pr, w=widths[col_idx], type="dxa")
            w_element("shd", tc_pr, val="clear", color="auto", fill=bg)
            w_element("vAlign", tc_pr, val="center")
            p = element("w:p", tc)
            w_element("spacing", element("w:pPr", p), before=0, after=0, line=276, lineRule="auto")
            if row_idx == 0:
                _w_run(p, plain(cell), bold=True, color=INDIGO, size=19)
            else:
                _w_inline(p, cell)
    _w_paragraph(body, "", after=80)


def _w_code_box(body, lines):
    tbl = element("w:tbl", body)
    tbl_pr = element("w:tblPr", tbl)
    w_element("tblW", tbl_pr, w=9360, type="dxa")
    borders = element("w:tblBorders", tbl_pr)
    for edge in ("top", "left", "bottom", "right"):
        w_element(edge, borders, val="single", sz=6 if edge == "left" else 4, space=0,
                  color=INDIGO if edge == "left" else LINE)
    grid = element("w:tblGrid", tbl)
    w_element("gridCol", grid, w=9360)
    tr = element("w:tr", tbl)
    tc = element("w:tc", tr)
    tc_pr = element("w:tcPr", tc)
    w_element("tcW", tc_pr, w=9360, type="dxa")
    w_element("shd", tc_pr, val="clear", color="auto", fill=CANVAS)
    mar = element("w:tcMar", tc_pr)
    for side, val in (("top", 100), ("bottom", 100), ("left", 140), ("right", 140)):
        w_element(side, mar, w=val, type="dxa")
    for line in lines:
        p = element("w:p", tc)
        ppr = element("w:pPr", p)
        w_element("pStyle", ppr, val="CodeBlock")
        w_element("spacing", ppr, before=0, after=20, line=230, lineRule="auto")
        _w_run(p, line if line else " ", font=MONO, size=16, color=INK)
    _w_paragraph(body, "", after=100)


def build_docx(destination):
    draft = read(DRAFTS / "WORK_DESIGN_DRAFT.md").splitlines()
    pkg = Package("守夜人 NightWatch 作品信息收集表与 Agent 设计方案", presentation=False)
    doc = element("w:document")
    body = element("w:body", doc)

    index = 0
    total = len(draft)
    seen_title = False
    while index < total:
        line = draft[index]
        stripped = line.strip()
        if not stripped:
            index += 1
            continue
        if stripped.startswith("```"):
            index += 1
            code_lines = []
            while index < total and not draft[index].strip().startswith("```"):
                code_lines.append(draft[index])
                index += 1
            if index < total:
                index += 1
            _w_code_box(body, code_lines)
            continue
        if stripped.startswith("|"):
            block = []
            while index < total and draft[index].strip().startswith("|"):
                block.append(draft[index])
                index += 1
            _w_table(body, table_rows("\n".join(block)))
            continue
        if stripped.startswith("# ") and not seen_title:
            seen_title = True
            _w_paragraph(body, stripped[2:].strip(), style="Title", border_bottom=INDIGO)
            index += 1
            if index < total and not draft[index].strip():
                index += 1
            if index < total and not draft[index].strip().startswith(("#", "|", "-", "```")):
                _w_paragraph(body, draft[index].strip(), style="Subtitle")
                index += 1
            continue
        if stripped.startswith("## "):
            _w_paragraph(body, stripped[3:].strip(), style="Heading1", border_bottom=LINE)
            index += 1
            continue
        if stripped.startswith("### "):
            _w_paragraph(body, stripped[4:].strip(), style="Heading2")
            index += 1
            continue
        if stripped.startswith("#### "):
            _w_paragraph(body, stripped[5:].strip(), style="Heading3")
            index += 1
            continue
        if stripped.startswith("- "):
            _w_paragraph(body, "• " + stripped[2:].strip(), indent_left=320, after=60)
            index += 1
            continue
        _w_paragraph(body, stripped)
        index += 1

    sect = element("w:sectPr", body)
    w_element("pgSz", sect, w=11906, h=16838)
    w_element("pgMar", sect, top=1134, right=1134, bottom=1134, left=1134, header=708, footer=708, gutter=0)

    pkg.office_part("word/document.xml", doc, "wordprocessingml.document.main")
    pkg.office_part("word/styles.xml", _docx_styles_xml(), "wordprocessingml.styles")
    pkg.office_part("word/settings.xml", _docx_settings_xml(), "wordprocessingml.settings")
    pkg.office_part("word/fontTable.xml", _docx_font_table_xml(), "wordprocessingml.fontTable")
    pkg.relate("word/document.xml", [
        ("styles", "styles.xml"),
        ("settings", "settings.xml"),
        ("fontTable", "fontTable.xml"),
    ])
    pkg.write(destination)


def build_all(output_dir: Path | None = None) -> dict[str, Path]:
    target = (output_dir or (DRAFTS / "exports")).resolve()
    target.mkdir(parents=True, exist_ok=True)
    slides = load_slides()
    bench_rows, details = load_benchmarks()
    slides[10].table = bench_rows

    html_path = target / f"{DECK_NAME}.html"
    pptx_path = target / f"{DECK_NAME}.pptx"
    docx_path = target / f"{WORD_NAME}.docx"

    html_path.write_text(build_html(slides, details), encoding="utf-8")
    build_pptx(slides, details, pptx_path)
    build_docx(docx_path)
    return {"html": html_path, "pptx": pptx_path, "docx": docx_path}


def main() -> int:
    parser = argparse.ArgumentParser(description="Build editable NightWatch HTML, PPTX, and DOCX submission artifacts.")
    parser.add_argument("--output-dir", type=Path, default=DRAFTS / "exports")
    args = parser.parse_args()
    outputs = build_all(args.output_dir)
    for kind, path in outputs.items():
        print(f"Built {kind.upper()}: {path} ({path.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
