"""Regression validation for Wave 6 submission artifacts and repository links."""

from __future__ import annotations

import posixpath
import re
from pathlib import Path
from urllib.parse import unquote
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from scripts import build_submission_artifacts as builder

REPO_ROOT = builder.ROOT
EXPORTS_DIR = REPO_ROOT / "docs" / "submission" / "exports"
REL_LINK_RE = re.compile(r"(?<!!)\[[^\[\]\n]+\]\(([^)\s]+)\)")
SECRET_RE = re.compile(r"\bnwtok-[a-zA-Z0-9_-]{8,}|\bBearer[ \t]+(?!<)(?=[A-Za-z0-9._~+/-]*[A-Za-z0-9]{3})[A-Za-z0-9._~+/-]{16,}")


def _validate_ooxml_zip(path: Path) -> tuple[set[str], dict[str, ET.Element]]:
    with ZipFile(path, "r") as archive:
        names = set(archive.namelist())
        assert "[Content_Types].xml" in names
        assert "_rels/.rels" in names
        parsed: dict[str, ET.Element] = {}
        for name in names:
            raw = archive.read(name)
            parsed[name] = ET.fromstring(raw)
            if name == "[Content_Types].xml" or name.endswith(".rels"):
                assert b"<ns0:" not in raw, f"{name} must use default OPC namespace without ns0 prefix"

        ct = parsed["[Content_Types].xml"]
        overrides = {
            elem.attrib["PartName"].lstrip("/")
            for elem in ct
            if elem.tag.endswith("}Override")
        }
        for name in names:
            if name != "[Content_Types].xml" and not name.endswith(".rels"):
                assert name in overrides, f"Missing Content_Types Override for {name}"

        for name, root in parsed.items():
            if not name.endswith(".rels"):
                continue
            rels_dir = posixpath.dirname(name)
            owner_dir = posixpath.dirname(rels_dir) if rels_dir.endswith("_rels") else ""
            for rel in root:
                if not rel.tag.endswith("}Relationship"):
                    continue
                if rel.attrib.get("TargetMode") == "External":
                    continue
                target = rel.attrib["Target"]
                resolved = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join(owner_dir, target))
                assert resolved in names, f"Broken OOXML relationship in {name}: {target} -> {resolved}"
    return names, parsed


def test_build_submission_artifacts_generates_all_three_files(tmp_path):
    outputs = builder.build_all(tmp_path)
    assert set(outputs) == {"html", "pptx", "docx"}
    for path in outputs.values():
        assert path.is_file() and path.stat().st_size > 10_000


def test_html_deck_contains_all_15_slides_real_svgs_and_honest_cloud_slots(tmp_path):
    html_path = builder.build_all(tmp_path)["html"]
    text = html_path.read_text(encoding="utf-8")
    for idx in range(1, 16):
        assert f'class="slide slide-{idx}"' in text
        assert f"{idx:02d} / 15" in text
    for chart in ("ablation_comparison.svg", "category_breakdown.svg", "ablation_comparison_v2_100.svg"):
        assert f"data-chart='{chart}'" in text
    for metric in ("37.5%", "57.5%", "100.0%", "97.0%", "95.0%", "88.0%", "99.0%", "deepseek-v4.1-flash-1017"):
        assert metric in text
    assert not SECRET_RE.search(text)


def test_pptx_ooxml_package_is_strictly_valid_15_slides_with_notes(tmp_path):
    pptx_path = builder.build_all(tmp_path)["pptx"]
    names, parsed = _validate_ooxml_zip(pptx_path)
    slides = sorted(n for n in names if re.fullmatch(r"ppt/slides/slide\d+\.xml", n))
    notes = sorted(n for n in names if re.fullmatch(r"ppt/notesSlides/notesSlide\d+\.xml", n))
    assert len(slides) == 15
    assert len(notes) == 15
    pres = parsed["ppt/presentation.xml"]
    sld_sz = next(el for el in pres if el.tag.endswith("}sldSz"))
    assert sld_sz.attrib["cx"] == "12192000" and sld_sz.attrib["cy"] == "6858000"
    for slide_part in slides:
        texts = [el.text for el in parsed[slide_part].iter() if el.tag.endswith("}t") and el.text]
        assert len("".join(texts).strip()) >= 20, f"Slide {slide_part} unexpectedly empty"
    for note_part in notes:
        texts = [el.text for el in parsed[note_part].iter() if el.tag.endswith("}t") and el.text]
        assert "演示 " in "".join(texts) and "问答 " in "".join(texts)


def test_docx_ooxml_package_is_strictly_valid_with_sections_and_tables(tmp_path):
    docx_path = builder.build_all(tmp_path)["docx"]
    names, parsed = _validate_ooxml_zip(docx_path)
    assert {"word/document.xml", "word/styles.xml", "word/settings.xml", "word/fontTable.xml"} <= names
    doc = parsed["word/document.xml"]
    body_text = "".join(el.text for el in doc.iter() if el.tag.endswith("}t") and el.text)
    for heading in (
        "作品信息收集表",
        "一、行业背景与核心痛点",
        "二、方案总体架构与华为云 AgentArts 深度集成",
        "三、核心创新点",
        "四、核心演示场景与关键实现",
        "五、评测体系与有效性验证",
        "六、应用价值、商业模式与可复制推广路径",
        "88.0% (88/100)",
        "95.0%",
    ):
        assert heading in body_text, f"Missing expected DOCX content: {heading}"
    tables = [el for el in doc.iter() if el.tag.endswith("}tbl")]
    assert len(tables) >= 12


def test_committed_submission_exports_match_builder_outputs(tmp_path):
    rebuilt = builder.build_all(tmp_path)
    for kind, generated in rebuilt.items():
        committed = EXPORTS_DIR / generated.name
        assert committed.is_file(), f"Missing exported {kind} artifact: {committed}"
        assert committed.read_bytes() == generated.read_bytes(), f"Exported {committed.name} is stale; re-run build_submission_artifacts.py"


def test_all_repository_markdown_relative_links_resolve():
    markdown_files = [
        REPO_ROOT / "README.md",
        REPO_ROOT / "web-warroom" / "README.md",
        REPO_ROOT / "chaos-arena" / "README.md",
        REPO_ROOT / "agentarts-skills" / "README.md",
        *sorted((REPO_ROOT / "docs").rglob("*.md")),
    ]
    broken: list[str] = []
    for md_file in markdown_files:
        content = md_file.read_text(encoding="utf-8-sig")
        for match in REL_LINK_RE.finditer(content):
            raw_target = match.group(1).strip()
            if raw_target.startswith(("http://", "https://", "mailto:", "#")):
                continue
            rel_path = unquote(raw_target.split("#", 1)[0])
            if not rel_path:
                continue
            target = (md_file.parent / rel_path).resolve()
            if not target.exists():
                broken.append(f"{md_file.relative_to(REPO_ROOT)} -> {raw_target}")
    assert broken == [], f"Broken relative Markdown links: {broken}"


def test_no_secrets_leaked_in_submission_exports_or_docs():
    targets = [
        *sorted((REPO_ROOT / "docs" / "submission").glob("*.md")),
        EXPORTS_DIR / f"{builder.DECK_NAME}.html",
    ]
    for path in targets:
        text = path.read_text(encoding="utf-8-sig")
        assert not SECRET_RE.search(text), f"Potential secret found in {path}"
    for office_file in (EXPORTS_DIR / f"{builder.DECK_NAME}.pptx", EXPORTS_DIR / f"{builder.WORD_NAME}.docx"):
        with ZipFile(office_file, "r") as archive:
            for member in archive.namelist():
                raw = archive.read(member).decode("utf-8", errors="ignore")
                assert not SECRET_RE.search(raw), f"Potential secret found in {office_file.name}:{member}"
