#!/usr/bin/env python3
"""Packs built Sentry USB programs into one update zip for
Settings > Updates > Install from a file.

    python3 -I tools/make-update-zip.py --programs release \\
        --version 2026.49.5d --note "Possible fix for the Wi-Fi drop"

Prints the path of the zip it wrote. On any problem it writes one line to
stderr and exits non-zero. It never asks for input.

The zip (format 1; crates/api/src/update_file.rs reads it on the Pi) holds,
at its top level:

- manifest.json: format, version, built_at, commit, note, and the name, size
  and SHA-256 of every other file.
- The programs of one or more boards, named like release assets:
  sentryusb-<board>, sentryusb-tesla-telemetry-<board> and
  sentryusb-ble-action-<board>. A board needs all three.
- source.tar.gz: SOURCE_DIRS of the source tree in one top folder, like
  GitHub's source archive of a tag. The Pi's startup migration installs its
  scripts and unit files from it, since a build that is not a release has no
  tag to download.
"""
import argparse
import datetime
import gzip
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import zipfile

FORMAT = 1
PROGRAMS = ("sentryusb", "sentryusb-tesla-telemetry", "sentryusb-ble-action")
# Board: (ELF class, ELF machine). The names are the release asset suffixes.
BOARDS = {
    "linux-arm64-a53": (2, 183),
    "linux-arm64-a72": (2, 183),
    "linux-arm64-a76": (2, 183),
    "linux-armv7": (1, 40),
    "linux-amd64": (2, 62),
}
# Releases also carry the a72 build under this older name; a zip has no use for it.
ALIAS = "linux-arm64"
# What the startup migration (crates/sentryusb/src/migrate.rs) reads its files from.
SOURCE_DIRS = ("run", "setup", "server", "pi-gen-sources")
SOURCE_REQUIRED = ("run/archiveloop", "setup/pi/apply-runtime-patches.sh")
SOURCE_ENTRY = "source.tar.gz"
VERSION = re.compile(r"v?\d{1,9}\.\d{1,9}\.\d{1,9}d?(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?")
MAX_NOTE = 4000
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Problem(Exception):
    """Something the caller must fix; its text is the one line printed."""


class Parser(argparse.ArgumentParser):
    def error(self, message):
        sys.stderr.write(f"make-update-zip: {message} (see --help)\n")
        sys.exit(2)


def parse_args(argv):
    parser = Parser(
        prog="make-update-zip.py",
        description="Packs built Sentry USB programs into sentryusb-update-<version>.zip "
        "for Settings > Updates > Install from a file. Prints the zip's path.",
        epilog='example: python3 -I tools/make-update-zip.py --programs release '
        '--version 2026.49.5d --note "Possible fix for the Wi-Fi drop"',
    )
    parser.add_argument("--programs", required=True, metavar="DIR",
        help="folder of built programs named like release assets, for example "
        "sentryusb-linux-arm64-a76 (all three programs of each board)")
    parser.add_argument("--version", required=True,
        help="version the Pi records, for example 2026.49.5d (a d after the "
        "number marks a developer build)")
    parser.add_argument("--note", required=True,
        help="what this build is for; shown before it is installed")
    parser.add_argument("--commit",
        help="commit the programs were built from (default: HEAD of --source, "
        "with -dirty when tracked files are changed)")
    parser.add_argument("--board", choices=sorted(BOARDS),
        help="the programs in --programs have no board in their names "
        "(sentryusb, sentryusb-tesla-telemetry, sentryusb-ble-action, as in "
        "target/<target>/release) and are for this board")
    parser.add_argument("--out", default=".", metavar="DIR",
        help="folder to write the zip to (default: the current folder)")
    parser.add_argument("--source", default=ROOT, metavar="DIR",
        help="Sentry USB source tree the programs were built from "
        "(default: the one this tool is in)")
    parser.add_argument("--built-at", metavar="TIME",
        help="build time as RFC 3339, for example 2026-12-06T18:04:00Z (default: now)")
    parser.add_argument("--skip-program-check", action="store_true",
        help="do not check that each program is a Linux executable for its board (tests)")
    return parser.parse_args(argv)


def find_programs(folder, board):
    """{name in the zip: path}, for every board with programs in the folder."""
    if not os.path.isdir(folder):
        raise Problem(f"{folder} is not a folder")
    found = {}
    if board:
        for program in PROGRAMS:
            path = os.path.join(folder, program)
            if os.path.isfile(path) and not os.path.islink(path):
                found[f"{program}-{board}"] = path
    else:
        for name in sorted(os.listdir(folder)):
            path = os.path.join(folder, name)
            wanted = any(name == f"{program}-{b}" for program in PROGRAMS for b in BOARDS)
            if wanted and os.path.isfile(path) and not os.path.islink(path):
                found[name] = path
            elif not any(name == f"{program}-{ALIAS}" for program in PROGRAMS):
                sys.stderr.write(f"ignored: {name}\n")
    boards = sorted(b for b in BOARDS if any(f"{program}-{b}" in found for program in PROGRAMS))
    if not boards:
        expected = "sentryusb" if board else "sentryusb-linux-arm64-a76"
        raise Problem(f"no programs found in {folder} (expected files such as {expected})")
    for b in boards:
        for program in PROGRAMS:
            if f"{program}-{b}" not in found:
                missing = program if board else f"{program}-{b}"
                raise Problem(f"{folder} has no {missing}; a board needs all three programs")
    return found


def check_program(name, path):
    board = next(b for b in BOARDS if name.endswith("-" + b))
    elf_class, machine = BOARDS[board]
    with open(path, "rb") as f:
        header = f.read(20)
    if (len(header) < 20 or header[:4] != b"\x7fELF" or header[4] != elf_class
            or header[5] != 1 or int.from_bytes(header[18:20], "little") != machine):
        raise Problem(f"{path} is not a Linux program for {board}")


def digest(path):
    sha256, size = hashlib.sha256(), 0
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            sha256.update(block)
            size += len(block)
    return size, sha256.hexdigest()


def git(source, *args):
    try:
        done = subprocess.run(["git", "-C", source, *args], capture_output=True, check=True)
    except (OSError, subprocess.CalledProcessError):
        return None
    return done.stdout


def default_commit(source):
    head = git(source, "rev-parse", "--short=12", "HEAD")
    if not head:
        raise Problem(f"{source} is not a git checkout; pass --commit")
    changed = git(source, "status", "--porcelain", "--untracked-files=no")
    return head.decode().strip() + ("-dirty" if changed and changed.strip() else "")


def source_files(source):
    """The files of SOURCE_DIRS, as paths relative to the source tree: the
    ones git tracks in a checkout, every file otherwise."""
    listed = git(source, "ls-files", "-z", "--", *SOURCE_DIRS)
    if listed is not None:
        files = [name for name in listed.decode().split("\0") if name]
    else:
        files = []
        for top in SOURCE_DIRS:
            for folder, _, names in os.walk(os.path.join(source, top)):
                files += [os.path.relpath(os.path.join(folder, name), source) for name in names]
    files = sorted(name.replace(os.sep, "/") for name in files if os.path.lexists(os.path.join(source, name)))
    for required in SOURCE_REQUIRED:
        if required not in files:
            raise Problem(f"{source} is not a Sentry USB source tree (no {required})")
    return files


def source_archive(source, version, built):
    """source.tar.gz as bytes. The same tree, version and time give the same bytes."""
    top = f"sentryusb-{version.lstrip('v')}"
    raw = io.BytesIO()
    with gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as packed:
        with tarfile.open(fileobj=packed, mode="w", format=tarfile.PAX_FORMAT) as tar:
            folders = set()
            for name in source_files(source):
                path = os.path.join(source, name)
                if os.path.islink(path) or not os.path.isfile(path):
                    raise Problem(f"{name} in the source tree is not a plain file")
                parts = name.split("/")
                for depth in range(len(parts)):
                    folder = "/".join([top] + parts[:depth])
                    if folder not in folders:
                        folders.add(folder)
                        info = tarfile.TarInfo(folder)
                        info.type, info.mode, info.mtime = tarfile.DIRTYPE, 0o755, built
                        tar.addfile(info)
                info = tarfile.TarInfo(f"{top}/{name}")
                info.size = os.path.getsize(path)
                info.mode = 0o755 if os.access(path, os.X_OK) else 0o644
                info.mtime = built
                with open(path, "rb") as f:
                    tar.addfile(info, f)
    return raw.getvalue()


def build(args):
    if not VERSION.fullmatch(args.version) or len(args.version) > 48:
        raise Problem(f"{args.version!r} is not a version (expected one like 2026.49.5d)")
    if not args.note.strip():
        raise Problem("the note is empty")
    if len(args.note) > MAX_NOTE:
        raise Problem(f"the note is longer than {MAX_NOTE} characters")
    if args.built_at:
        try:
            built = datetime.datetime.fromisoformat(args.built_at.replace("Z", "+00:00"))
        except ValueError:
            raise Problem(f"{args.built_at!r} is not a time (expected one like 2026-12-06T18:04:00Z)") from None
        if built.tzinfo is None:
            raise Problem(f"{args.built_at!r} has no time zone (expected one like 2026-12-06T18:04:00Z)")
        built = built.astimezone(datetime.timezone.utc)
    else:
        built = datetime.datetime.now(datetime.timezone.utc)
    built = built.replace(microsecond=0)
    if not os.path.isdir(args.source):
        raise Problem(f"{args.source} is not a folder")
    commit = args.commit if args.commit is not None else default_commit(args.source)
    if not re.fullmatch(r"[!-~]{1,64}", commit):
        raise Problem(f"{commit!r} is not a commit (1 to 64 characters, no spaces)")

    programs = find_programs(args.programs, args.board)
    if not args.skip_program_check:
        for name, path in programs.items():
            check_program(name, path)
    source = source_archive(args.source, args.version, int(built.timestamp()))

    files = []
    for name, path in programs.items():
        size, sha256 = digest(path)
        if size == 0:
            raise Problem(f"{path} is empty")
        files.append({"name": name, "size": size, "sha256": sha256})
    files.append({"name": SOURCE_ENTRY, "size": len(source), "sha256": hashlib.sha256(source).hexdigest()})
    manifest = {
        "format": FORMAT,
        "version": args.version,
        "built_at": built.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "commit": commit,
        "note": args.note,
        "files": files,
    }

    os.makedirs(args.out, exist_ok=True)
    out = os.path.abspath(os.path.join(args.out, f"sentryusb-update-{args.version}.zip"))
    partial = out + ".partial"
    stamp = built.timetuple()[:6]

    def entry(name, method):
        info = zipfile.ZipInfo(name, date_time=stamp)
        info.compress_type = method
        info.create_system = 3
        info.external_attr = 0o100644 << 16
        return info

    try:
        with zipfile.ZipFile(partial, "w", compresslevel=6) as archive:
            archive.writestr(entry("manifest.json", zipfile.ZIP_DEFLATED), json.dumps(manifest, indent=2) + "\n")
            for name, path in programs.items():
                with open(path, "rb") as src, archive.open(entry(name, zipfile.ZIP_DEFLATED), "w") as dst:
                    shutil.copyfileobj(src, dst, 1024 * 1024)
            archive.writestr(entry(SOURCE_ENTRY, zipfile.ZIP_STORED), source)
        os.replace(partial, out)
    finally:
        if os.path.exists(partial):
            os.remove(partial)

    boards = sorted(b for b in BOARDS if f"{PROGRAMS[0]}-{b}" in programs)
    sys.stderr.write(f"{args.version} ({commit}) for {', '.join(boards)}: {os.path.getsize(out)} bytes\n")
    return out


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        out = build(args)
    except Problem as problem:
        sys.stderr.write(f"make-update-zip: {problem}\n")
        return 1
    except OSError as error:
        sys.stderr.write(f"make-update-zip: {error}\n")
        return 1
    print(out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
