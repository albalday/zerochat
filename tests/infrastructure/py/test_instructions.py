import hashlib
import os
import stat
import unittest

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
        self.call("write", id="format", text="Nuevo", expected=entry["sha256"])
        reset, error = self.call("write", id="format", reset=True)
        self.assertIsNone(error)
        self.assertEqual(reset["instructions"]["format"], entry["text"])
        self.assertFalse((self.directory / entry["name"]).exists())
        self.assertEqual(self.call("write", id="global", reset=True)[1]["code"], -32602)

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
        self.assertEqual(self.call("write", id="format", reset=True)[1]["code"], -32602)
