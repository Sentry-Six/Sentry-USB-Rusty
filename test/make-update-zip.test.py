#!/usr/bin/env python3
"""tools/make-update-zip.py: what it packs, and that every problem is one
line on stderr and a non-zero exit, with nothing asked of the caller.

The Pi's side of the format is tested in crates/api/src/update_file.rs, which
runs the same tool.
"""
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile

REPO = Path(__file__).resolve().parents[1]
TOOL = REPO / 'tools/make-update-zip.py'
PROGRAMS = ('sentryusb', 'sentryusb-tesla-telemetry', 'sentryusb-ble-action')


def elf(elf_class, machine):
    header = bytearray(64)
    header[:4] = b'\x7fELF'
    header[4], header[5] = elf_class, 1
    header[18:20] = machine.to_bytes(2, 'little')
    return bytes(header)


ARM64, ARMV7 = elf(2, 183), elf(1, 40)


class MakeUpdateZip(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)
        self.programs = self.dir / 'programs'
        self.programs.mkdir()
        self.source = self.dir / 'source'
        for name, text in (('run/archiveloop', '#!/bin/bash\n'), ('setup/pi/apply-runtime-patches.sh', '#!/bin/bash\n'),
                           ('server/ble/sentryusb-ble.py', 'pass\n'), ('web/index.html', 'not packed\n')):
            path = self.source / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        os.chmod(self.source / 'run/archiveloop', 0o755)

    def tearDown(self):
        self.temp.cleanup()

    def board(self, board, header=ARM64, names=PROGRAMS):
        for name in names:
            (self.programs / f'{name}-{board}').write_bytes(header + name.encode())

    def run_tool(self, *args, version='2026.49.5d', note='Possible fix'):
        command = [sys.executable, '-I', str(TOOL), '--programs', str(self.programs), '--source', str(self.source),
                   '--commit', 'b5341f24da3d', '--out', str(self.dir / 'out'), *args]
        if version is not None:
            command += ['--version', version]
        if note is not None:
            command += ['--note', note]
        return subprocess.run(command, capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=60)

    def refused(self, *args, **kwargs):
        done = self.run_tool(*args, **kwargs)
        self.assertNotEqual(done.returncode, 0)
        self.assertEqual(done.stdout, '')
        lines = [line for line in done.stderr.splitlines() if not line.startswith('ignored: ')]
        self.assertEqual(len(lines), 1, done.stderr)
        self.assertTrue(lines[0].startswith('make-update-zip: '), lines[0])
        self.assertFalse(list((self.dir / 'out').glob('*')) if (self.dir / 'out').exists() else [])
        return lines[0][len('make-update-zip: '):]

    def test_packs_every_board_with_a_manifest_and_the_source(self):
        self.board('linux-arm64-a76')
        self.board('linux-armv7', ARMV7)
        # Releases carry the a72 build under an older name too; other files are not programs.
        self.board('linux-arm64')
        (self.programs / 'notes.txt').write_text('not a program')
        done = self.run_tool('--built-at', '2026-12-06T12:04:00-06:00')
        self.assertEqual(done.returncode, 0, done.stderr)
        out = Path(done.stdout.strip())
        self.assertEqual(done.stdout, f'{out}\n')
        self.assertEqual(out, Path(os.path.abspath(self.dir / 'out/sentryusb-update-2026.49.5d.zip')))
        self.assertIn('ignored: notes.txt', done.stderr)

        with zipfile.ZipFile(out) as archive:
            self.assertIsNone(archive.testzip())
            manifest = json.loads(archive.read('manifest.json'))
            listed = {f['name'] for f in manifest['files']}
            self.assertEqual(set(archive.namelist()), listed | {'manifest.json'})
            self.assertEqual(listed, {f'{p}-{b}' for p in PROGRAMS for b in ('linux-arm64-a76', 'linux-armv7')} | {'source.tar.gz'})
            for entry in manifest['files']:
                data = archive.read(entry['name'])
                self.assertEqual((entry['size'], entry['sha256']), (len(data), hashlib.sha256(data).hexdigest()))
            for info in archive.infolist():
                self.assertEqual(info.external_attr >> 16, 0o100644, info.filename)
            source = archive.read('source.tar.gz')
        self.assertEqual({k: manifest[k] for k in ('format', 'version', 'built_at', 'commit', 'note')}, {
            'format': 1, 'version': '2026.49.5d', 'built_at': '2026-12-06T18:04:00Z',
            'commit': 'b5341f24da3d', 'note': 'Possible fix'})

        with tarfile.open(fileobj=io.BytesIO(source)) as tar:
            members = {m.name: m for m in tar}
        top = 'sentryusb-2026.49.5d'
        self.assertEqual({name for name, m in members.items() if m.isfile()}, {
            f'{top}/run/archiveloop', f'{top}/setup/pi/apply-runtime-patches.sh', f'{top}/server/ble/sentryusb-ble.py'})
        self.assertTrue(all(m.isfile() or m.isdir() for m in members.values()))
        self.assertTrue(all(name == top or name.startswith(top + '/') for name in members))
        self.assertEqual(members[f'{top}/run/archiveloop'].mode, 0o755)
        self.assertEqual(members[f'{top}/server/ble/sentryusb-ble.py'].mode, 0o644)

        # The same inputs give the same source archive.
        again = self.run_tool('--built-at', '2026-12-06T18:04:00Z')
        with zipfile.ZipFile(again.stdout.strip()) as archive:
            self.assertEqual(archive.read('source.tar.gz'), source)

    def test_board_flag_takes_programs_as_cargo_names_them(self):
        for name in PROGRAMS:
            (self.programs / name).write_bytes(ARM64)
        done = self.run_tool('--board', 'linux-arm64-a53', version='v2026.49.5d')
        self.assertEqual(done.returncode, 0, done.stderr)
        with zipfile.ZipFile(done.stdout.strip()) as archive:
            self.assertEqual(set(archive.namelist()), {f'{p}-linux-arm64-a53' for p in PROGRAMS} | {'manifest.json', 'source.tar.gz'})
        Path(done.stdout.strip()).unlink()
        (self.programs / 'sentryusb-ble-action').unlink()
        self.assertEqual(self.refused('--board', 'linux-arm64-a53'),
                         f'{self.programs} has no sentryusb-ble-action; a board needs all three programs')

    def test_every_problem_is_one_line_and_writes_nothing(self):
        self.assertEqual(self.refused(), f'no programs found in {self.programs} (expected files such as sentryusb-linux-arm64-a76)')
        self.board('linux-arm64-a76', names=PROGRAMS[:2])
        self.assertEqual(self.refused(), f'{self.programs} has no sentryusb-ble-action-linux-arm64-a76; a board needs all three programs')
        self.board('linux-arm64-a76')
        for version in ('2026.49', 'latest', '2026.49.5d;reboot', '2026.49.5 d', ''):
            self.assertEqual(self.refused(version=version), f'{version!r} is not a version (expected one like 2026.49.5d)')
        self.assertEqual(self.refused(note='  '), 'the note is empty')
        self.assertEqual(self.refused(note='x' * 4001), 'the note is longer than 4000 characters')
        self.assertEqual(self.refused('--built-at', 'yesterday'), "'yesterday' is not a time (expected one like 2026-12-06T18:04:00Z)")
        self.assertIn('the following arguments are required: --version', self.refused(version=None))
        self.assertIn('the following arguments are required: --note', self.refused(note=None))
        # A program built for another board, or not a program at all.
        self.board('linux-armv7')
        self.assertEqual(self.refused(), f"{self.programs / 'sentryusb-ble-action-linux-armv7'} is not a Linux program for linux-armv7")
        self.assertEqual(self.run_tool('--skip-program-check').returncode, 0)
        (self.dir / 'out/sentryusb-update-2026.49.5d.zip').unlink()
        self.board('linux-armv7', ARMV7)
        (self.source / 'setup/pi/apply-runtime-patches.sh').unlink()
        self.assertEqual(self.refused(), f'{self.source} is not a Sentry USB source tree (no setup/pi/apply-runtime-patches.sh)')

    def test_help_lists_every_flag_and_an_example(self):
        done = subprocess.run([sys.executable, '-I', str(TOOL), '--help'], capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(done.returncode, 0)
        for flag in ('--programs', '--version', '--note', '--commit', '--board', '--out', '--source', '--built-at'):
            self.assertIn(flag, done.stdout)
        self.assertIn('example: python3 -I tools/make-update-zip.py --programs', done.stdout)


if __name__ == '__main__':
    unittest.main()
