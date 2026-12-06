import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import zerochat

class BuiltinDiffTest(unittest.TestCase):
    def test_generate_file_diff_validations_working_tree_and_commit(self):
        for bad_path in ("", "   ", "a" * (zerochat.MAX_PATH_LENGTH + 1), "/path/to/nonexistent/file_xyz.txt"):
            with self.subTest(bad_path=bad_path), self.assertRaises(ValueError):
                zerochat.generate_file_diff(bad_path, zerochat.project_context())
        with tempfile.TemporaryDirectory() as tmp_dir:
            repo_path = Path(tmp_dir).resolve()
            subprocess.run(["git", "init"], cwd=str(repo_path), check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=str(repo_path), check=True)
            subprocess.run(["git", "config", "user.name", "Test User"], cwd=str(repo_path), check=True)

            target_file = repo_path / "sample.txt"
            target_file.write_text("line 1\nline 2\n", encoding="utf-8")

            # 1. Untracked file (working tree diff vs /dev/null)
            res_untracked = zerochat.generate_file_diff(str(target_file), zerochat.project_context())
            self.assertTrue(res_untracked["success"])
            self.assertTrue(res_untracked["has_diff"])
            self.assertEqual(res_untracked["mode"], "working_tree")
            self.assertIn("+line 1", res_untracked["diff"])
            self.assertEqual((res_untracked["fileName"], res_untracked["relPath"]), ("sample.txt", "sample.txt"))
            self.assertEqual(res_untracked["fullFile"], "line 1\nline 2\n")

            # 2. Commit file -> clean working tree
            subprocess.run(["git", "add", "sample.txt"], cwd=str(repo_path), check=True)
            subprocess.run(["git", "commit", "-m", "initial commit"], cwd=str(repo_path), check=True, capture_output=True)

            res_clean = zerochat.generate_file_diff(str(target_file), zerochat.project_context())
            self.assertTrue(res_clean["success"])
            self.assertFalse(res_clean["has_diff"])
            self.assertTrue(res_clean["has_commit_history"])

            # 3. Commit fallback -> returns diff of the commit
            res_fallback = zerochat.generate_file_diff(str(target_file), zerochat.project_context(), commit_fallback=True)
            self.assertTrue(res_fallback["success"])
            self.assertTrue(res_fallback["has_diff"])
            self.assertEqual(res_fallback["mode"], "commit")
            self.assertIn("+line 1", res_fallback["diff"])
            self.assertEqual(res_fallback["fullFile"], "line 1\nline 2\n")

            # 4. Modify file -> working tree diff vs HEAD
            target_file.write_text("line 1\nline 2 modified\nline 3\n", encoding="utf-8")
            res_modified = zerochat.generate_file_diff(str(target_file), zerochat.project_context())
            self.assertTrue(res_modified["success"])
            self.assertTrue(res_modified["has_diff"])
            self.assertEqual(res_modified["mode"], "working_tree")
            self.assertIn("-line 2", res_modified["diff"])
            self.assertIn("+line 2 modified", res_modified["diff"])

            # 5. El visor recibe el archivo entero; un diff histórico fallido no cae al fichero actual (M98-T26).
            self.assertEqual(res_modified["fullFile"], "line 1\nline 2 modified\nline 3\n")
            self.assertIsNone(zerochat._full_file_bytes("git", repo_path, target_file, "inexistente.txt", res_fallback["commit"]))

            # 6. Tope de bytes: la salida de git diff cabe en N y se corta con aviso en N+1; el archivo entero
            # del visor solo va si cabe.
            size = len(res_modified["diff"].encode("utf-8"))
            with patch.object(zerochat, "DIFF_MAX_BYTES", size):
                exact = zerochat.generate_file_diff(str(target_file), zerochat.project_context())
                self.assertEqual((exact["truncated"], exact["diff"]), (False, res_modified["diff"]))
            with patch.object(zerochat, "DIFF_MAX_BYTES", size - 1):
                cut = zerochat.generate_file_diff(str(target_file), zerochat.project_context())
                self.assertTrue(cut["truncated"])
                self.assertTrue(cut["diff"].endswith(f"[Diff truncated at {size - 1} bytes]\n"))
                self.assertNotIn("+line 3", cut["diff"])
            file_size = target_file.stat().st_size
            for limit, embedded in ((file_size, True), (file_size - 1, False)):
                with patch.object(zerochat, "DIFF_MAX_BYTES", limit):
                    full_file = zerochat.generate_file_diff(str(target_file), zerochat.project_context())["fullFile"]
                    self.assertEqual(full_file is not None, embedded, limit)

            # 7. Default context lines is 5
            lines_file = repo_path / "context_test.txt"
            lines_file.write_text("".join(f"line {i}\n" for i in range(1, 21)), encoding="utf-8")
            subprocess.run(["git", "add", "context_test.txt"], cwd=str(repo_path), check=True)
            subprocess.run(["git", "commit", "-m", "add context test"], cwd=str(repo_path), check=True, capture_output=True)

            # Modify line 10
            modified_lines = [f"line {i}\n" for i in range(1, 21)]
            modified_lines[9] = "line 10 MODIFIED\n"
            lines_file.write_text("".join(modified_lines), encoding="utf-8")

            res_context = zerochat.generate_file_diff(str(lines_file), zerochat.project_context())
            diff_text = res_context["diff"]
            # 5 lines before: lines 5, 6, 7, 8, 9
            self.assertIn("line 5", diff_text)
            self.assertIn("line 9", diff_text)
            # 5 lines after: lines 11, 12, 13, 14, 15
            self.assertIn("line 11", diff_text)
            self.assertIn("line 15", diff_text)
            # Lines further away (line 3 and line 16) should not be in the hunk
            self.assertNotIn("line 3\n", diff_text)
            self.assertNotIn("line 16\n", diff_text)

