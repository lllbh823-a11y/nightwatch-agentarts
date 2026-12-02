#!/usr/bin/env python3
"""Validate and reproducibly package uploadable Huawei Cloud AgentArts skills."""

from __future__ import annotations

import os
import py_compile
import re
import stat
import zipfile
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory

import yaml

SKILL_DIRS = ["oom-triage", "latency-db", "bad-release-rollback"]
MAX_ZIP_BYTES = 10 * 1024 * 1024
MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024
ZIP_TIMESTAMP = (2026, 1, 1, 0, 0, 0)
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,62}$")
_SHARED_TEXT_SAFETY = Path(__file__).resolve().parent.parent / "mcp-servers/common/text_safety.py"


def parse_frontmatter(skill_md: Path) -> dict[str, str]:
    lines = skill_md.read_text(encoding="utf-8-sig").splitlines()
    if not lines or lines[0].rstrip() != "---":
        raise ValueError(f"{skill_md}: missing opening YAML frontmatter '---'")
    end = next((idx for idx, line in enumerate(lines[1:], 1) if line.rstrip() == "---"), None)
    if end is None:
        raise ValueError(f"{skill_md}: missing closing YAML frontmatter '---'")
    try:
        meta = yaml.safe_load("\n".join(lines[1:end]))
    except yaml.YAMLError as error:
        raise ValueError(f"{skill_md}: invalid YAML frontmatter") from error
    if not isinstance(meta, dict):
        raise ValueError(f"{skill_md}: frontmatter must be a mapping")
    return meta


def _excluded(path: Path) -> bool:
    attributes = getattr(path.lstat(), "st_file_attributes", 0)
    return (path.is_symlink() or path.is_junction() or path.name.startswith(".")
            or path.name == "__pycache__" or path.suffix.lower() == ".pyc"
            or bool(attributes & stat.FILE_ATTRIBUTE_HIDDEN))


def validate_skill_dir(skill_dir: Path) -> dict[str, str]:
    skill_md = skill_dir / "SKILL.md"
    if not skill_md.is_file() or _excluded(skill_md) or not skill_md.resolve().is_relative_to(skill_dir.resolve()):
        raise FileNotFoundError(f"Missing regular SKILL.md in {skill_dir}")
    if skill_md.stat().st_size > MAX_UNCOMPRESSED_BYTES:
        raise ValueError(f"{skill_md}: exceeds uncompressed size limit")
    meta = parse_frontmatter(skill_md)
    name, description = meta.get("name"), meta.get("description")
    if not isinstance(name, str) or not NAME_RE.fullmatch(name):
        raise ValueError(f"{skill_md}: invalid skill name")
    if name != skill_dir.name:
        raise ValueError(f"{skill_md}: frontmatter name must match the directory name")
    if not isinstance(description, str) or len(description.strip()) < 20:
        raise ValueError(f"{skill_md}: description too short for reliable AgentArts routing")
    return meta


def _files(skill_dir: Path):
    root = skill_dir.resolve()
    for directory, dirs, files in os.walk(root):
        current = Path(directory)
        dirs[:] = sorted(name for name in dirs if not _excluded(current / name)
                         and (current / name).resolve().is_relative_to(root))
        for name in sorted(files):
            path = current / name
            if not _excluded(path) and path.resolve().is_relative_to(root) and path.is_file():
                yield path.relative_to(root).as_posix(), path


def _package(skill_dir: Path, destination: Path) -> None:
    files = dict(_files(skill_dir))
    if skill_dir.name == "bad-release-rollback" and "scripts/diff_risk_scanner.py" in files:
        files["scripts/text_safety.py"] = _SHARED_TEXT_SAFETY

    temp = None
    try:
        with NamedTemporaryFile(dir=destination.parent, suffix=".zip.tmp", delete=False) as file:
            temp = Path(file.name)
        with TemporaryDirectory(dir=destination.parent) as compile_dir, zipfile.ZipFile(
            temp, "w", compression=zipfile.ZIP_DEFLATED,
        ) as archive:
            total = 0
            for relative, source in sorted(files.items()):
                if source.stat().st_size > MAX_UNCOMPRESSED_BYTES - total:
                    raise ValueError(f"{destination.name}: exceeds uncompressed size limit")
                script = relative.startswith("scripts/") and relative.endswith(".py")
                if script:
                    py_compile.compile(str(source), cfile=str(Path(compile_dir) / "check.pyc"), doraise=True)
                info = zipfile.ZipInfo(f"{skill_dir.name}/{relative}", date_time=ZIP_TIMESTAMP)
                info.create_system = 3
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = (stat.S_IFREG | (0o755 if script else 0o644)) << 16
                with source.open("rb") as reader, archive.open(info, "w") as writer:
                    while chunk := reader.read(64 * 1024):
                        total += len(chunk)
                        if total > MAX_UNCOMPRESSED_BYTES:
                            raise ValueError(f"{destination.name}: exceeds uncompressed size limit")
                        writer.write(chunk)
        if temp.stat().st_size > MAX_ZIP_BYTES:
            raise ValueError(f"{destination.name}: exceeds 10 MiB compressed size limit")
        os.replace(temp, destination)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def package_all(base_dir: Path | None = None) -> list[Path]:
    root = (base_dir or Path(__file__).resolve().parent).resolve()
    dist_dir = root / "dist"
    if dist_dir.is_symlink() or dist_dir.is_junction():
        raise ValueError("dist must be a regular directory")
    dist_dir.mkdir(parents=True, exist_ok=True)
    created = []
    for skill_name in SKILL_DIRS:
        skill_dir = root / skill_name
        if _excluded(skill_dir) or not skill_dir.resolve().is_relative_to(root):
            raise ValueError(f"{skill_name}: skill directory must be inside the package root")
        validate_skill_dir(skill_dir)
        destination = dist_dir / f"{skill_name}.zip"
        _package(skill_dir, destination)
        created.append(destination)
    return created


def main() -> int:
    for archive in package_all():
        print(f"Packaged: {archive} ({archive.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
