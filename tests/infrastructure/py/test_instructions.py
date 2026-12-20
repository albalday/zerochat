import hashlib
import io
import os
import stat
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

from backend import use_data_dir, zerochat


class InstructionsTest(unittest.TestCase):
    def setUp(self):
        directory = use_data_dir(self)
        self.ctx = zerochat.SecurityContext(directory)
        self.directory = zerochat.get_instructions_dir()

    def call(self, action, **params):
        result, error, _ = zerochat.dispatch_local(f"zerochat/instructions/{action}", params, self.ctx)
        return result, error

    def test_defaults_limits_and_private_permissions(self):
        initialized, error, _ = zerochat.dispatch_local("initialize", {}, self.ctx)
        self.assertIsNone(error)
        self.assertEqual(initialized["instructions"], {
            "format": zerochat.DEFAULT_FORMAT_PROMPT, "formatCustomized": False, "global": "", "learned": "",
            "formatSha256": self.call("read", id="format")[0]["sha256"], "unavailable": [],
        })
        self.assertFalse(self.directory.exists())
        for key, (_, limit, default) in zerochat._INSTRUCTION_FILES.items():
            with self.subTest(key=key):
                entry, error = self.call("read", id=key)
                self.assertIsNone(error)
                self.assertEqual(entry["text"], default)
                self.assertFalse(entry["customized"])
                text = "😀" * (limit - 1) + "\r\n"
                saved, error = self.call("write", id=key, text=text, expected=entry["sha256"])
                self.assertIsNone(error)
                path = self.directory / saved["name"]
                raw = path.read_bytes()
                self.assertEqual(raw, text.replace("\r\n", "\n").encode())
                self.assertEqual(saved["sha256"], hashlib.sha256(raw).hexdigest())
                if os.name == "posix":
                    self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
                    self.assertEqual(stat.S_IMODE(self.directory.stat().st_mode), 0o700)
                result, error = self.call("write", id=key, text=text + "x", expected=saved["sha256"])
                self.assertIsNone(result)
                self.assertEqual(error["code"], -32602)
                self.assertIn(str(limit), error["message"])
                self.assertEqual(path.read_bytes(), raw)
                _, error = self.call("write", id=key, text=" ", expected=saved["sha256"])
                self.assertIsNone(error)
                self.assertFalse(path.exists())

    def test_conflict_reset_and_reverting_to_default(self):
        entry, _ = self.call("read", id="format")
        saved, _ = self.call("write", id="format", text="Custom", expected=entry["sha256"])
        self.assertTrue(saved["instructions"]["formatCustomized"])
        _, error = self.call("write", id="format", text="Stale", expected=entry["sha256"])
        self.assertEqual(error["code"], zerochat.FILE_CONFLICT_CODE)
        reverted, error = self.call("write", id="format", text=entry["text"], expected=saved["sha256"])
        self.assertIsNone(error)
        self.assertEqual(reverted["sha256"], entry["sha256"])
        newer, _ = self.call("write", id="format", text="  Nuevo  ", expected=entry["sha256"])
        self.assertEqual(newer["instructions"]["formatSha256"], newer["sha256"])
        _, error = self.call("write", id="format", reset=True, expected=saved["sha256"])
        self.assertEqual(error["code"], zerochat.FILE_CONFLICT_CODE)
        self.assertEqual(self.call("read", id="format")[0]["text"], "  Nuevo  ")
        reset, error = self.call("write", id="format", reset=True, expected=newer["instructions"]["formatSha256"])
        self.assertIsNone(error)
        self.assertEqual(reset["instructions"]["format"], entry["text"])
        self.assertFalse((self.directory / entry["name"]).exists())
        self.assertEqual(self.call("write", id="global", reset=True)[1]["code"], -32602)

    def test_corrupted_file_does_not_break_initialization_or_sibling_write(self):
        self.directory.mkdir()
        (self.directory / "learned-instructions.md").write_bytes(b"\xff")
        initialized, error, _ = zerochat.dispatch_local("initialize", {}, self.ctx)
        self.assertIsNone(error)
        self.assertEqual(initialized["instructions"]["unavailable"], ["learned"])
        self.assertEqual(initialized["instructions"]["learned"], "")
        self.assertEqual(self.call("read", id="learned")[1]["code"], -32602)
        entry, _ = self.call("read", id="global")
        saved, error = self.call("write", id="global", text="Preferencias", expected=entry["sha256"])
        self.assertIsNone(error)
        self.assertEqual(saved, {**self.call("read", id="global")[0], "instructions": {
            **initialized["instructions"], "global": "Preferencias",
        }})

    def test_disk_read_limits_with_multibyte_and_crlf(self):
        self.directory.mkdir()
        for key, (name, limit, default) in zerochat._INSTRUCTION_FILES.items():
            path = self.directory / name
            for body in ("😀" * limit, "😀" * (limit - 2) + "\r\nx"):
                with self.subTest(key=key, crlf="\r" in body):
                    raw = body.encode()
                    path.write_bytes(raw)
                    entry, error = self.call("read", id=key)
                    self.assertIsNone(error)
                    self.assertEqual(entry["text"], body)
                    self.assertEqual(entry["sha256"], hashlib.sha256(raw).hexdigest())
                    path.write_bytes(raw + b"x")
                    entry, error = self.call("read", id=key)
                    self.assertIsNone(entry)
                    self.assertEqual(error["code"], -32602)
                    self.assertIn(str(limit), error["message"])
                    snapshot = zerochat.get_effective_instructions()
                    self.assertEqual(snapshot[key], default)
                    self.assertEqual(snapshot["unavailable"], [key])
            path.unlink()

    def test_symlinks_and_runner_grant(self):
        grant = zerochat.TokenGrant("token", "runner", "", 0)
        for action in ("read", "write"):
            self.assertFalse(grant.allows(f"zerochat/instructions/{action}", {"id": "format"}))
        target = self.directory.with_name("outside")
        target.mkdir()
        (target / "format.md").write_text("outside", encoding="utf-8")
        self.directory.symlink_to(target, target_is_directory=True)
        self.assertEqual(self.call("read", id="format")[1]["code"], -32602)
        self.directory.unlink()
        self.directory.mkdir()
        (self.directory / "format.md").symlink_to(target / "format.md")
        self.assertEqual(self.call("read", id="format")[1]["code"], -32602)
        self.assertEqual(self.call("write", id="format", reset=True, expected="stale")[1]["code"], -32602)

    def test_cli_learn_flag(self):
        parser = zerochat.build_parser()
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertTrue(zerochat._handle_cli_learn(parser, parser.parse_args(["--learn"])))
        self.assertEqual(out.getvalue(), "")

        self.assertTrue(zerochat._handle_cli_learn(parser, parser.parse_args(["--learn", "- Prefiere castellano"])))
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertTrue(zerochat._handle_cli_learn(parser, parser.parse_args(["--learn"])))
        self.assertEqual(out.getvalue(), "- Prefiere castellano\n")

        limit = zerochat.MAX_LEARNED_INSTRUCTIONS_CHARS
        exact = "a" * limit
        with patch("sys.stdin", io.StringIO(exact)):
            self.assertTrue(zerochat._handle_cli_learn(parser, parser.parse_args(["--learn", "-"])))
        self.assertEqual(self.call("read", id="learned")[0]["text"], exact)

        with patch("sys.stdin", io.StringIO(exact + "x")), self.assertRaises(SystemExit) as exc:
            zerochat._handle_cli_learn(parser, parser.parse_args(["--learn", "-"]))
        self.assertEqual(exc.exception.code, zerochat.RUN_EXIT_ARGS)
        self.assertEqual(self.call("read", id="learned")[0]["text"], exact)

        self.assertTrue(zerochat._handle_cli_learn(parser, parser.parse_args(["--learn", ""])))
        self.assertFalse((self.directory / "learned-instructions.md").exists())

        for bad in (["--learn", "--prompt", "hola"], ["--learn", "--notify", "hola"]):
            with self.assertRaises(SystemExit) as exc:
                zerochat._handle_cli_learn(parser, parser.parse_args(bad))
            self.assertEqual(exc.exception.code, zerochat.RUN_EXIT_ARGS)
