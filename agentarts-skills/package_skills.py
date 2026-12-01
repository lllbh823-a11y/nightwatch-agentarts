#!/usr/bin/env python3
"""Validate and package Huawei Cloud AgentArts Skills into uploadable ZIP archives."""

from __future__ import annotations

import re
import zipfile
from pathlib import Path

SKILL_DIRS = ["oom-triage", "latency-db", "bad-release-rollback"]
MAX_ZIP_BYTES = 10 * 1024 * 1024  # 10 MB Huawei Cloud AgentArts limit
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,62}$")


def parse_frontmatter(skill_md: Path) -> dict[str, str]:
    text = skill_md.read_text(encoding="utf-8")
    lines = text.splitlines()
    if len(lines) < 3 or lines[0].strip() != "---":
        raise ValueError(f"{skill_md}: missing opening YAML frontmatter '---'")
    end_idx = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            end_idx = idx
            break
    if end_idx is None:
        raise ValueError(f"{skill_md}: missing closing YAML frontmatter '---'")

    meta: dict[str, str] = {}
    for line in lines[1:end_idx]:
        if ":" in line:
            key, val = line.split(":", 1)
            meta[key.strip()] = val.strip()
    return meta


def validate_skill_dir(skill_dir: Path) -> dict[str, str]:
    skill_md = skill_dir / "SKILL.md"
    if not skill_md.is_file():
        raise FileNotFoundError(f"Missing SKILL.md in {skill_dir}")
    meta = parse_frontmatter(skill_md)
    name = meta.get("name", "")
    desc = meta.get("description", "")
    if not NAME_RE.match(name):
        raise ValueError(f"{skill_md}: invalid skill name '{name}' (must match {NAME_RE.pattern})")
    if name != skill_dir.name:
        raise ValueError(f"{skill_md}: frontmatter name '{name}' != directory name '{skill_dir.name}'")
    if len(desc) < 20:
        raise ValueError(f"{skill_md}: description too short for reliable AgentArts routing")
    return meta


def package_all(base_dir: Path | None = None) -> list[Path]:
    root = base_dir or Path(__file__).resolve().parent
    dist_dir = root / "dist"
    dist_dir.mkdir(parents=True, exist_ok=True)
    created: list[Path] = []

    for skill_name in SKILL_DIRS:
        skill_dir = root / skill_name
        validate_skill_dir(skill_dir)
        zip_path = dist_dir / f"{skill_name}.zip"
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for file_path in sorted(skill_dir.rglob("*")):
                if file_path.is_dir() or "__pycache__" in file_path.parts or file_path.suffix == ".pyc":
                    continue
                arcname = Path(skill_name) / file_path.relative_to(skill_dir)
                zf.write(file_path, arcname.as_posix())
        size = zip_path.stat().st_size
        if size > MAX_ZIP_BYTES:
            raise ValueError(f"{zip_path} exceeds 10MB limit ({size} bytes)")
        created.append(zip_path)
    return created


def main() -> int:
    zips = package_all()
    for zp in zips:
        print(f"Packaged: {zp} ({zp.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
