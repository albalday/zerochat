import json
from pathlib import Path
import runpy
import subprocess
import sys
import unittest

from backend import use_data_dir, use_project, zerochat

SCRIPT = Path(__file__).resolve().parents[3] / "skills/zerochat/chat-history/scripts/history.py"
limits = runpy.run_path(str(SCRIPT))


class ChatHistoryTest(unittest.TestCase):
    def setUp(self):
        self.root = use_data_dir(self)
        self.project = use_project(self, self.root).key

    def query(self, *args, error=False):
        result = subprocess.run([sys.executable, "-I", str(SCRIPT), *args], cwd=self.root,
                                capture_output=True, text=True, timeout=10)
        if error:
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, "")
        else:
            self.assertEqual(result.returncode, 0, result.stderr)
        return [json.loads(line) for line in result.stdout.splitlines()]

    def test_scope_and_search(self):
        other = (self.root / "otro proyecto").as_posix()
        for cid, meta in [("general", {}), ("other", {"project": other}), ("chat", {"project": self.project}),
                          ("agent", {"project": self.project, "agent": "demo"})]:
            zerochat.save_conversation({"id": cid, "title": "Título", **meta},
                                       [{"id": "m", "role": "user", "content": "Árbol 100%"}])
        self.assertEqual({r["id"]: r["project"] for r in self.query("--search", "título")[:-1]},
                         {"general": "general", "chat": self.project, "agent": self.project, "other": other})
        self.assertEqual({r["id"] for r in self.query("--project", ".")[:-1]}, {"chat", "agent"})
        self.assertEqual([r["id"] for r in self.query("--project", "general")[:-1]], ["general"])
        self.assertEqual(self.query("--read", "other")[0]["content"], "Árbol 100%")
        self.assertEqual(self.query("--project", other, "--search", "árbol")[0]["id"], "other")
        self.assertEqual([r["id"] for r in self.query("--search", "árbol", "--agent", "demo")[:-1]], ["agent"])
        self.assertEqual(self.query("--search", "' OR 1=1 --"), [{"next_offset": None}])
        self.query("--read", "other", "--project", ".", error=True)
        self.query("--read", "chat", "--agent", "demo", error=True)

    def test_pages_and_full_export(self):
        page, chars = limits["PAGE"], limits["CHARS"]
        messages = [{"id": str(i), "role": "user", "content": "x" * (chars + i) if i < 2 else str(i)}
                    for i in range(page + 1)]
        for size in (page, page + 1):
            zerochat.save_conversation({"id": str(size), "project": self.project}, messages[:size])
            rows = self.query("--read", str(size))
            self.assertEqual(rows[-1], {"next_offset": page if size > page else None})
            self.assertEqual(len(rows), page + 1)
        self.assertNotIn("next_char", rows[0])
        self.assertEqual(rows[1]["next_char"], chars)
        read = ("--read", str(page + 1))
        self.assertEqual(self.query(*read, "--offset", "1", "--char", str(chars))[0]["content"], "x")
        self.assertEqual(self.query(*read, "--offset", str(page))[0]["position"], page)
        output = self.root / "dialogue.jsonl"
        self.query(*read, "--export", output)
        self.query("--read", str(page), "--export", output, error=True)
        self.assertEqual([json.loads(line)["content"] for line in output.read_text(encoding="utf-8").splitlines()],
                         [m["content"] for m in messages])
