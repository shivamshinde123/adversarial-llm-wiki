"""Build the private Python runtime the Windows app ships in resources/python/.

The bundle is the official Windows embeddable CPython 3.12 x64 package plus
the app's runtime dependencies installed from ``uv.lock`` and the
``adversarial-wiki`` package itself::

    resources/python/
      python.exe, python312.dll, python312.zip, *.pyd, ...   (embeddable zip)
      python312._pth                                        (controlled path)
      Lib/site-packages/                                    (locked wheels)
      bundle-manifest.json                                  (what was built)

Steps:

1. Download the pinned embeddable zip (or use ``--embed-zip``) and check its
   SHA-256 against :data:`EMBED_SHA256`.
2. Write ``python312._pth`` so the runtime's path is exactly the standard
   library zip, its own folder and ``Lib/site-packages``. A ``._pth`` file
   also makes Python ignore ``PYTHONPATH``/``PYTHONHOME``; the app adds
   ``-I`` as well.
3. ``uv export --frozen --no-dev --no-emit-project`` gives the locked set
   with hashes. ``uv pip install --target`` installs it for
   ``x86_64-pc-windows-msvc`` / CPython 3.12 with ``--require-hashes``,
   ``--only-binary :all:`` and ``--no-deps``: every file comes from the lock
   and nothing is resolved afresh. The same works on Linux, so the bundle can
   be built (but not run) on any OS.
4. ``uv build --wheel`` builds the project and it is installed with
   ``--no-deps``. Console-script launchers (``bin/``) are removed.
5. The installed distributions are compared with the lock: same names, same
   versions, nothing extra, and none of :data:`FORBIDDEN` (unused packages
   that must never come back).
6. When the build machine runs CPython 3.12, ``compileall`` writes
   ``unchecked-hash`` .pyc files so the helper starts faster.
7. ``bundle-manifest.json`` records the runtime, the packages, the file count
   and the size.

``--verify DIR`` re-runs step 5 on an existing bundle (for example the copy
inside a packaged app) and exits non-zero on any mismatch.

Only the standard library is used, so any Python 3.11+ can run this script.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
import urllib.request
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
DESKTOP = REPO / "desktop"
DEFAULT_OUTPUT = DESKTOP / "resources" / "python"
DEFAULT_CACHE = DESKTOP / ".cache" / "python"

# CPython 3.12.10 is the last 3.12 release with Windows binaries; later 3.12
# releases are source-only security releases. Its MD5 matches the one
# published on https://www.python.org/downloads/release/python-31210/.
PYTHON_VERSION = "3.12.10"
EMBED_URL = f"https://www.python.org/ftp/python/{PYTHON_VERSION}/python-{PYTHON_VERSION}-embed-amd64.zip"
EMBED_SHA256 = "4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3"
PTH_NAME = "python312._pth"
TARGET_PLATFORM = "x86_64-pc-windows-msvc"
TARGET_PYTHON = "3.12"
SITE_PACKAGES = Path("Lib") / "site-packages"
PROJECT = "adversarial-wiki"
#: Packages the core used to depend on and must not ship.
FORBIDDEN = frozenset({"numpy", "rank-bm25"})

#: PEP 508 environment of the bundled runtime, for evaluating lock markers.
TARGET_ENV = {
    "os_name": "nt",
    "sys_platform": "win32",
    "platform_system": "Windows",
    "platform_machine": "AMD64",
    "platform_python_implementation": "CPython",
    "implementation_name": "cpython",
    "python_version": TARGET_PYTHON,
    "python_full_version": PYTHON_VERSION,
    "implementation_version": PYTHON_VERSION,
}
_VERSION_VARS = {"python_version", "python_full_version", "implementation_version"}

PTH_CONTENT = "python312.zip\n.\nLib\\site-packages\n"


class BundleError(Exception):
    """The bundle could not be built or does not match the lock."""


# -- names, requirements and markers -------------------------------------------


def normalize(name: str) -> str:
    """PEP 503 normalized distribution name."""
    return re.sub(r"[-_.]+", "-", name).lower()


_TOKEN = re.compile(
    r"""\s*(?:
        (?P<str>'[^']*'|"[^"]*")
      | (?P<op>===|==|!=|<=|>=|~=|<|>|\(|\))
      | (?P<word>[A-Za-z_][A-Za-z0-9_.]*)
    )""",
    re.VERBOSE,
)


def _tokens(marker: str) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    pos = 0
    marker = marker.strip()
    while pos < len(marker):
        m = _TOKEN.match(marker, pos)
        if not m or m.end() == pos:
            raise BundleError(f"cannot parse marker: {marker!r}")
        kind = m.lastgroup or ""
        out.append((kind, m.group(kind)))
        pos = m.end()
        while pos < len(marker) and marker[pos].isspace():
            pos += 1
    return out


def _version_key(value: str) -> tuple[int, ...]:
    parts = value.split(".")
    if not all(p.isdigit() for p in parts):
        raise BundleError(f"unsupported version in marker: {value!r}")
    return tuple(int(p) for p in parts)


def _compare(left: str, op: str, right: str, as_version: bool) -> bool:
    if op in ("in", "not in"):
        found = left in right
        return found if op == "in" else not found
    if as_version and op != "===":
        a, b = _version_key(left), _version_key(right)
        width = max(len(a), len(b))
        a, b = a + (0,) * (width - len(a)), b + (0,) * (width - len(b))
    else:
        a, b = left, right  # type: ignore[assignment]
    if op in ("==", "==="):
        return a == b
    if op == "!=":
        return a != b
    if op == "<":
        return a < b
    if op == "<=":
        return a <= b
    if op == ">":
        return a > b
    if op == ">=":
        return a >= b
    raise BundleError(f"unsupported marker operator: {op!r}")


def evaluate_marker(marker: str, env: dict[str, str] = TARGET_ENV) -> bool:
    """Evaluate a PEP 508 marker for ``env``. Unknown syntax raises BundleError."""
    tokens = _tokens(marker)
    pos = 0

    def peek() -> tuple[str, str] | None:
        return tokens[pos] if pos < len(tokens) else None

    def take() -> tuple[str, str]:
        nonlocal pos
        if pos >= len(tokens):
            raise BundleError(f"unexpected end of marker: {marker!r}")
        pos += 1
        return tokens[pos - 1]

    def value() -> tuple[str, bool]:
        kind, text = take()
        if kind == "str":
            return text[1:-1], False
        if kind == "word" and text in env:
            return env[text], text in _VERSION_VARS
        raise BundleError(f"unknown marker variable {text!r} in {marker!r}")

    def comparison() -> bool:
        if peek() == ("op", "("):
            take()
            result = disjunction()
            if take() != ("op", ")"):
                raise BundleError(f"unbalanced parentheses in {marker!r}")
            return result
        left, left_version = value()
        kind, op = take()
        if kind == "word" and op == "not":
            if take() != ("word", "in"):
                raise BundleError(f"bad operator in {marker!r}")
            op = "not in"
        elif kind == "word" and op != "in":
            raise BundleError(f"bad operator {op!r} in {marker!r}")
        right, right_version = value()
        return _compare(left, op, right, left_version or right_version)

    def conjunction() -> bool:
        result = comparison()
        while peek() == ("word", "and"):
            take()
            result = comparison() and result
        return result

    def disjunction() -> bool:
        result = conjunction()
        while peek() == ("word", "or"):
            take()
            result = conjunction() or result
        return result

    result = disjunction()
    if pos != len(tokens):
        raise BundleError(f"trailing text in marker: {marker!r}")
    return result


_REQUIREMENT = re.compile(r"^(?P<name>[A-Za-z0-9][A-Za-z0-9._-]*)==(?P<version>[^\s;\\]+)\s*(?:;(?P<marker>[^\\]*))?")


def parse_locked_requirements(text: str) -> dict[str, tuple[str, str | None]]:
    """Parse ``uv export`` output into {normalized name: (version, marker)}.

    Only pinned ``name==version`` lines are accepted, as ``uv export`` writes
    them; anything else (an editable, a URL, an unpinned name) is an error.
    """
    out: dict[str, tuple[str, str | None]] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or line.startswith("--hash"):
            continue
        if line.startswith("-"):
            raise BundleError(f"unexpected option in exported requirements: {line!r}")
        m = _REQUIREMENT.match(line)
        if not m:
            raise BundleError(f"not a pinned requirement: {line!r}")
        name = normalize(m.group("name"))
        marker = (m.group("marker") or "").strip() or None
        if name in out:
            raise BundleError(f"{name} is listed twice")
        out[name] = (m.group("version"), marker)
    return out


def expected_packages(locked: dict[str, tuple[str, str | None]], project_version: str) -> dict[str, str]:
    """The distributions the bundle must contain: lock entries for Windows/3.12 plus the project."""
    expected = {
        name: version
        for name, (version, marker) in locked.items()
        if marker is None or evaluate_marker(marker)
    }
    expected[normalize(PROJECT)] = project_version
    return expected


# -- inspecting an installed bundle --------------------------------------------


def installed_packages(site_packages: Path) -> dict[str, str]:
    """{normalized name: version} read from every ``*.dist-info/METADATA``."""
    found: dict[str, str] = {}
    for meta in sorted(site_packages.glob("*.dist-info/METADATA")):
        name = version = None
        with open(meta, encoding="utf-8", errors="replace") as f:
            for line in f:
                if not line.strip():
                    break  # end of headers
                key, _, val = line.partition(":")
                if key == "Name":
                    name = val.strip()
                elif key == "Version":
                    version = val.strip()
        if not name or not version:
            raise BundleError(f"incomplete metadata: {meta}")
        key = normalize(name)
        if key in found:
            raise BundleError(f"{key} is installed twice")
        found[key] = version
    return found


def compare_packages(installed: dict[str, str], expected: dict[str, str]) -> list[str]:
    """Return human-readable problems; empty when the bundle matches exactly."""
    problems: list[str] = []
    for name in sorted(FORBIDDEN & installed.keys()):
        problems.append(f"forbidden package installed: {name}")
    for name in sorted(FORBIDDEN & expected.keys()):
        problems.append(f"forbidden package in the lock: {name}")
    for name in sorted(expected.keys() - installed.keys()):
        problems.append(f"missing: {name}=={expected[name]}")
    for name in sorted(installed.keys() - expected.keys()):
        problems.append(f"not in the lock: {name}=={installed[name]}")
    for name in sorted(expected.keys() & installed.keys()):
        if expected[name] != installed[name]:
            problems.append(f"version mismatch: {name} installed {installed[name]}, locked {expected[name]}")
    return problems


def tree_size(root: Path) -> tuple[int, int]:
    """(file count, total bytes) under ``root``."""
    count = total = 0
    for path in root.rglob("*"):
        if path.is_file() and not path.is_symlink():
            count += 1
            total += path.stat().st_size
    return count, total


# -- building ------------------------------------------------------------------


def project_version() -> str:
    with open(REPO / "pyproject.toml", "rb") as f:
        return tomllib.load(f)["project"]["version"]


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fetch_embed_zip(cache: Path) -> Path:
    cache.mkdir(parents=True, exist_ok=True)
    target = cache / Path(EMBED_URL).name
    if target.is_file() and sha256_file(target) == EMBED_SHA256:
        return target
    partial = target.with_suffix(".part")
    print(f"Downloading {EMBED_URL}")
    with urllib.request.urlopen(EMBED_URL, timeout=120) as response, open(partial, "wb") as f:  # noqa: S310 - fixed https URL
        shutil.copyfileobj(response, f)
    os.replace(partial, target)
    return target


def run(cmd: list[str], *, cwd: Path = REPO, capture: bool = False) -> str:
    print("+ " + " ".join(cmd), flush=True)
    result = subprocess.run(cmd, cwd=cwd, check=False, text=True,
                            stdout=subprocess.PIPE if capture else None)
    if result.returncode != 0:
        raise BundleError(f"command failed ({result.returncode}): {' '.join(cmd)}")
    return result.stdout or ""


def verify(bundle: Path, requirements_text: str) -> dict[str, str]:
    """Check a bundle against the exported lock; return its packages."""
    site = bundle / SITE_PACKAGES
    if not (bundle / "python.exe").is_file():
        raise BundleError(f"no python.exe in {bundle}")
    pth = bundle / PTH_NAME
    if not pth.is_file() or pth.read_text(encoding="utf-8") != PTH_CONTENT:
        raise BundleError(f"{pth} is missing or not the controlled path file")
    installed = installed_packages(site)
    expected = expected_packages(parse_locked_requirements(requirements_text), project_version())
    problems = compare_packages(installed, expected)
    if problems:
        raise BundleError("bundle does not match uv.lock:\n  " + "\n  ".join(problems))
    return installed


def export_requirements(uv: str, work: Path) -> str:
    out = work / "requirements.txt"
    run([uv, "export", "--frozen", "--no-dev", "--no-emit-project", "--format", "requirements-txt",
         "--output-file", str(out), "--quiet"])
    return out.read_text(encoding="utf-8")


def build(output: Path, cache: Path, uv: str, embed_zip: Path | None, compile_bytecode: bool) -> dict:
    zip_path = embed_zip or fetch_embed_zip(cache)
    actual = sha256_file(zip_path)
    if actual != EMBED_SHA256:
        raise BundleError(f"{zip_path} has SHA-256 {actual}, expected {EMBED_SHA256}")

    if output.exists():
        shutil.rmtree(output)
    output.mkdir(parents=True)
    with zipfile.ZipFile(zip_path) as zf:
        for member in zf.namelist():
            if member.startswith(("/", "\\")) or ".." in Path(member).parts:
                raise BundleError(f"unsafe path in {zip_path}: {member}")
        zf.extractall(output)
    (output / PTH_NAME).write_text(PTH_CONTENT, encoding="utf-8", newline="")
    site = output / SITE_PACKAGES
    site.mkdir(parents=True)

    target = ["--target", str(site), "--python-platform", TARGET_PLATFORM, "--python-version", TARGET_PYTHON,
              "--only-binary", ":all:", "--no-deps", "--link-mode", "copy", "--no-config", "--quiet"]
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        requirements = export_requirements(uv, work)
        run([uv, "pip", "install", *target, "--require-hashes", "-r", str(work / "requirements.txt")])
        run([uv, "build", "--wheel", "--out-dir", str(work / "wheel"), "--quiet", "--no-config"])
        wheels = sorted((work / "wheel").glob("adversarial_wiki-*.whl"))
        if len(wheels) != 1:
            raise BundleError(f"expected one project wheel, found {wheels}")
        run([uv, "pip", "install", *target, str(wheels[0])])

    # Console-script launchers are not used (the app runs `-m`) and are
    # small unsigned executables that only add AV noise.
    shutil.rmtree(site / "bin", ignore_errors=True)

    packages = verify(output, requirements)

    compiled = False
    if compile_bytecode:
        if sys.version_info[:2] == (3, 12):
            run([sys.executable, "-I", "-m", "compileall", "-q", "-j", "0",
                 "--invalidation-mode", "unchecked-hash", str(site)])
            compiled = True
        else:
            print(f"Skipping bytecode: this is Python {sys.version_info[0]}.{sys.version_info[1]}, "
                  "the bundle is 3.12 (pass --no-compile to silence).")

    files, size = tree_size(output)
    manifest = {
        "python": PYTHON_VERSION,
        "embed_url": EMBED_URL,
        "embed_sha256": EMBED_SHA256,
        "uv_lock_sha256": sha256_file(REPO / "uv.lock"),
        "platform": TARGET_PLATFORM,
        "bytecode": "unchecked-hash" if compiled else "none",
        "packages": dict(sorted(packages.items())),
        "files": files,
        "bytes": size,
    }
    (output / "bundle-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help="bundle folder (replaced)")
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE, help="download cache folder")
    parser.add_argument("--embed-zip", type=Path, help="use this embeddable zip instead of downloading")
    parser.add_argument("--uv", default=shutil.which("uv") or "uv", help="uv executable")
    parser.add_argument("--no-compile", action="store_true", help="do not precompile .pyc files")
    parser.add_argument("--verify", type=Path, metavar="BUNDLE",
                        help="only check an existing bundle against uv.lock")
    args = parser.parse_args(argv)
    try:
        if args.verify:
            with tempfile.TemporaryDirectory() as tmp:
                packages = verify(args.verify.resolve(), export_requirements(args.uv, Path(tmp)))
            files, size = tree_size(args.verify)
            print(f"OK: {args.verify} matches uv.lock ({len(packages)} distributions, "
                  f"{files} files, {size / 1e6:.1f} MB)")
            return 0
        manifest = build(args.output.resolve(), args.cache.resolve(), args.uv, args.embed_zip, not args.no_compile)
    except BundleError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    print(f"Built {args.output}: Python {manifest['python']}, {len(manifest['packages'])} distributions, "
          f"{manifest['files']} files, {manifest['bytes'] / 1e6:.1f} MB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
