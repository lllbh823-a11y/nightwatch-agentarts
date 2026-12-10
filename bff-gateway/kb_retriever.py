"""Structured Markdown Runbook & Postmortem Retriever for NightWatch BFF.

Parses YAML frontmatter (`doc_id`, `domain`, `service_scope`, `severity`) and `##` sections
from both `knowledge-base/runbooks/` and `knowledge-base/generated/` so:
1. RAG hits always cite real runbooks present on disk (KB-001..KB-030 as Teammate C adds them).
2. Newly saved Postmortem drafts in `knowledge-base/generated/` become immediately retrievable
   for S6_REPEAT_POSTMORTEM continuous-learning flywheel demonstrations.
"""

from __future__ import annotations

import math
import re
import stat
import time
from collections import Counter
from collections.abc import Iterator
from threading import RLock
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

DOMAIN_ALIASES: dict[str, set[str]] = {
    "bad-release": {"bad-release", "bad-release-rollback", "release", "502"},
    "latency": {"latency-db", "latency", "slow-sql", "db"},
    "latency-db": {"latency-db", "latency", "slow-sql", "db"},
    "oom": {"oom-triage", "oom", "memory"},
    "oom-triage": {"oom-triage", "oom", "memory"},
    "cache-avalanche": {"cache-avalanche", "cache", "redis", "latency-db"},
    "security": {"security-guard", "security", "prompt-injection", "bad-release"},
    "security-guard": {"security-guard", "security", "prompt-injection"},
    "repeat-postmortem": {"bad-release", "latency-db", "oom-triage", "cache-avalanche", "postmortem"},
}

TOKEN_RE = re.compile(r"[a-zA-Z0-9_-]{2,}|[\u4e00-\u9fff]{2,}")
DOC_ID_RE = re.compile(r"[A-Za-z0-9_.-]{1,128}")
GUIDANCE_RE = re.compile(
    r"\b(?:SOP|remediation|mitigation|resolution|recovery|rollback)\b|根因排查|自愈|处置|回滚|恢复",
    re.IGNORECASE,
)


def valid_document_id(doc_id: str) -> bool:
    return doc_id not in {".", ".."} and DOC_ID_RE.fullmatch(doc_id) is not None


@dataclass
class LexicalField:
    counts: Counter[str]
    length: int

    @classmethod
    def from_text(cls, text: str) -> LexicalField:
        counts = Counter(_terms(text))
        return cls(counts, counts.total())

    def bm25(self, weights: dict[str, float], avg_length: float) -> float:
        # The runbooks are short and similarly structured. Use mild length normalization.
        k1, b = 1.2, 0.4
        normalization = k1 * (1 - b + b * self.length / avg_length)
        return sum(
            weights[term] * freq * (k1 + 1) / (freq + normalization)
            for term in sorted(weights.keys() & self.counts.keys())
            if (freq := self.counts[term])
        )


@dataclass
class KBDocument:
    doc_id: str
    title: str
    domain: str
    service_scope: list[str]
    severity: str
    updated_at: str
    source: str  # "runbook" | "postmortem"
    path: Path
    lexical: LexicalField
    section_fields: dict[str, LexicalField]
    incident_id: str
    sections: dict[str, str] = field(default_factory=dict)
    raw_text: str = ""


def _terms(text: str) -> Iterator[str]:
    for match in TOKEN_RE.findall(text.lower()):
        yield match
        # Add 2-char CJK bigrams for smoother Chinese matching without external deps.
        if len(match) > 2 and "\u4e00" <= match[0] <= "\u9fff":
            for i in range(len(match) - 1):
                yield match[i : i + 2]


def _tokenize(text: str) -> set[str]:
    return set(_terms(text))


def _parse_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    lines = text.splitlines()
    if len(lines) < 3 or lines[0].strip() != "---":
        return {}, text
    end_idx = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            end_idx = idx
            break
    if end_idx is None:
        return {}, text

    meta: dict[str, Any] = {}
    list_key = None
    for line in lines[1:end_idx]:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if list_key and stripped.startswith("- "):
            meta[list_key].append(stripped[2:].strip().strip("'\""))
            continue
        list_key = None
        if ":" not in line:
            continue
        key, raw_val = line.split(":", 1)
        val = raw_val.strip()
        if not val:
            list_key = key.strip()
            meta[list_key] = []
        elif val.startswith("[") and val.endswith("]"):
            items = [item.strip().strip("'\"") for item in val[1:-1].split(",") if item.strip()]
            meta[key.strip()] = items
        else:
            meta[key.strip()] = val.strip("'\"")
    body = "\n".join(lines[end_idx + 1 :])
    return meta, body


def _parse_sections(body: str) -> tuple[str, dict[str, str]]:
    title = ""
    sections: dict[str, str] = {}
    current_heading = "overview"
    buf: list[str] = []

    for line in body.splitlines():
        stripped = line.strip()
        if stripped.startswith("# ") and not title:
            title = stripped[2:].strip()
            continue
        if stripped.startswith("## "):
            if any(line.strip() for line in buf):
                sections[current_heading] = "\n".join(buf).strip()
            buf = []
            current_heading = stripped[3:].strip()
            continue
        buf.append(line)

    if any(line.strip() for line in buf):
        sections[current_heading] = "\n".join(buf).strip()
    return title, sections


def _load_markdown_doc(path: Path, source: str) -> KBDocument | None:
    try:
        raw = path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeError):
        return None
    meta, body = _parse_frontmatter(raw)
    title, sections = _parse_sections(body)
    doc_id = str(meta.get("doc_id") or path.stem)
    domain = str(meta.get("domain") or ("postmortem" if source == "postmortem" else "general")).lower()
    scope_val = meta.get("service_scope")
    if isinstance(scope_val, list):
        service_scope = [str(s).strip() for s in scope_val if str(s).strip()]
    elif isinstance(scope_val, str) and scope_val:
        service_scope = [scope_val.strip()]
    else:
        service_scope = []

    return KBDocument(
        doc_id=doc_id,
        title=title or str(meta.get("title") or doc_id),
        domain=domain,
        service_scope=service_scope,
        severity=str(meta.get("severity") or "P1"),
        updated_at=str(meta.get("updated_at") or ""),
        source=source,
        path=path,
        sections=sections,
        raw_text=raw,
        lexical=LexicalField.from_text(f"{doc_id} {domain} {' '.join(service_scope)} {body}"),
        section_fields={heading: LexicalField.from_text(f"{heading}\n{text}")
                        for heading, text in sections.items() if heading != "overview"},
        incident_id=str(meta.get("incident_id") or "") if source == "postmortem" else "",
    )


class StructuredKBRetriever:
    """Lightweight metadata + section-aware Markdown retriever with automatic mtime refresh."""

    def __init__(self, kb_root: Path, *, include_postmortems: bool = True) -> None:
        self.kb_root = kb_root
        self._sources = (("runbooks", "runbook"), ("generated", "postmortem")) if include_postmortems else (
            ("runbooks", "runbook"),
        )
        self._cache_sig: tuple[tuple[str, int, int, int], ...] = ()
        self._docs: list[KBDocument] = []
        self._idf: dict[str, float] = {}
        self._average_lengths = (1.0, 1.0)
        self._scan_until = 0.0
        self._directory_sig: tuple[int | None, ...] = ()
        self._lock = RLock()

    def _ensure_loaded(self) -> list[KBDocument]:
        with self._lock:
            now = time.monotonic()
            directory_sig = []
            for name, _ in self._sources:
                try:
                    directory_sig.append((self.kb_root / name).stat().st_mtime_ns)
                except OSError:
                    directory_sig.append(None)
            sig = tuple(directory_sig)
            if sig != self._directory_sig or now >= self._scan_until:
                self._scan()
                self._directory_sig = sig
                self._scan_until = now + 1.0
            return self._docs

    def _scan(self) -> None:
        files: list[tuple[str, Path, int, int, int]] = []
        for directory, source in self._sources:
            for path in (self.kb_root / directory).glob("*.md"):
                try:
                    metadata = path.lstat()
                except OSError:
                    continue
                if stat.S_ISREG(metadata.st_mode):
                    files.append((source, path, metadata.st_mtime_ns, metadata.st_size, metadata.st_ino))
        files.sort(key=lambda item: (item[0] == "postmortem", -item[2] if item[0] == "postmortem" else 0, item[1].name))
        sig = tuple((str(path), mtime, size, inode) for _, path, mtime, size, inode in files)
        if sig != self._cache_sig:
            docs: list[KBDocument] = []
            for source, path, *_ in files:
                doc = _load_markdown_doc(path, source)
                if doc is not None:
                    docs.append(doc)
            frequencies = Counter(term for doc in docs for term in doc.lexical.counts)
            self._idf = {
                term: math.log1p((len(docs) - count + 0.5) / (count + 0.5))
                for term, count in frequencies.items()
            }
            sections = [field for doc in docs for field in doc.section_fields.values()]
            self._average_lengths = (
                max(1.0, sum(doc.lexical.length for doc in docs) / max(1, len(docs))),
                max(1.0, sum(field.length for field in sections) / max(1, len(sections))),
            )
            self._docs = docs
            self._cache_sig = sig

    def _guidance_section(self, doc: KBDocument) -> str | None:
        return next((heading for heading in doc.section_fields if GUIDANCE_RE.search(heading)),
                    next(iter(doc.section_fields), None))

    def _pick_snippet(self, doc: KBDocument, heading: str | None = None) -> str:
        section = heading or self._guidance_section(doc)
        content = doc.sections.get(section, doc.sections.get("overview", ""))
        cleaned = " ".join(line.strip("- *") for line in content.splitlines() if line.strip())
        return (cleaned[:160] + ("..." if len(cleaned) > 160 else "")) if cleaned else doc.title

    def search(
        self,
        query: str = "",
        *,
        domain: str | None = None,
        service_id: str | None = None,
        top_k: int = 3,
        prefer_postmortem: bool = False,
    ) -> list[dict[str, Any]]:
        with self._lock:
            docs = self._ensure_loaded()
            idf = self._idf
            avg_doc, avg_section = self._average_lengths
        if not docs:
            return []

        q_tokens = _tokenize(query)
        weights = {term: idf[term] for term in sorted(q_tokens) if term in idf}
        weight_sum = sum(weights.values()) or 1.0
        target_domains = DOMAIN_ALIASES.get((domain or "").lower(), {(domain or "").lower()}) if domain else set()

        scored: list[tuple[bool, float, KBDocument, str | None]] = []
        for doc in docs:
            score = 0.0
            domain_match = doc.domain in target_domains
            service_match = bool(service_id and service_id in doc.service_scope)
            if domain_match:
                score += 0.52

            if service_match:
                score += 0.25

            section_score, section = max(
                ((field.bm25(weights, avg_section), heading) for heading, field in doc.section_fields.items()),
                default=(0.0, None), key=lambda item: item[0],
            )
            doc_score = doc.lexical.bm25(weights, avg_doc)
            score += 0.30 * min(1.0, (0.9 * doc_score + 0.1 * section_score) / weight_sum)

            preferred = (
                prefer_postmortem
                and doc.source == "postmortem"
                and (not target_domains or domain_match)
                and (not service_id or service_match)
                and (not q_tokens or doc_score > 0 or domain_match or service_match)
            )
            if preferred:
                score += 0.28

            if score > 0:
                scored.append((preferred, score, doc, section if section_score else self._guidance_section(doc)))

        # Scoped postmortems are indexed newest-first, so the latest applicable precedent leads.
        scored.sort(key=lambda item: (item[0], 0 if item[0] and domain and service_id else item[1]), reverse=True)
        results: list[dict[str, Any]] = []
        for _, sc, doc, section in scored[:max(0, top_k)]:
            results.append(
                {
                    "doc_id": doc.doc_id,
                    "title": doc.title,
                    "domain": doc.domain,
                    "source": doc.source,
                    "service_scope": list(doc.service_scope),
                    "score": min(0.98, round(sc, 2)),
                    "snippet": self._pick_snippet(doc, section),
                    "matched_section": section,
                }
            )
        return results

    def _find_document(self, doc_id: str) -> KBDocument | None:
        if not valid_document_id(doc_id):
            return None
        return next((doc for doc in self._ensure_loaded() if doc.doc_id == doc_id), None)

    def postmortem_incident_id(self, doc_id: str) -> str | None:
        doc = self._find_document(doc_id)
        return (doc.incident_id or None) if doc else None

    def get_document(self, doc_id: str) -> dict[str, Any] | None:
        doc = self._find_document(doc_id)
        if doc is None:
            return None
        return {
            "doc_id": doc.doc_id,
            "title": doc.title,
            "domain": doc.domain,
            "service_scope": list(doc.service_scope),
            "severity": doc.severity,
            "updated_at": doc.updated_at,
            "source": doc.source,
            "filename": doc.path.name,
            "sections": dict(doc.sections),
            "snippet": self._pick_snippet(doc),
            "markdown_content": doc.raw_text,
        }

    def list_postmortems(self, limit: int = 20) -> list[dict[str, Any]]:
        docs = [d for d in self._ensure_loaded() if d.source == "postmortem"]
        return [
            {
                "doc_id": d.doc_id,
                "title": d.title,
                "domain": d.domain,
                "service_scope": list(d.service_scope),
                "updated_at": d.updated_at,
                "filename": d.path.name,
                "snippet": self._pick_snippet(d),
                "markdown_content": d.raw_text,
            }
            for d in docs[:max(0, limit)]
        ]

    def stats(self) -> dict[str, int]:
        docs = self._ensure_loaded()
        return self._counts(docs)

    def detailed_stats(self) -> dict[str, Any]:
        docs = self._ensure_loaded()
        return {**self._counts(docs), "by_domain": dict(sorted(Counter(doc.domain for doc in docs).items()))}

    @staticmethod
    def _counts(docs: list[KBDocument]) -> dict[str, int]:
        return {
            "total_docs": len(docs),
            "runbooks": sum(1 for d in docs if d.source == "runbook"),
            "postmortems": sum(1 for d in docs if d.source == "postmortem"),
        }
