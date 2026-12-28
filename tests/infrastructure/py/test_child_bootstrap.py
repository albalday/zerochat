import marshal
import os
import py_compile
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import zerochat


class ChildBootstrapTest(unittest.TestCase):
    def test_arranca_por_ruta_exacta_con_cache_ausente_valida_y_danada(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            backend = root / "zerochat.py"
            project = root / "project"
            project.mkdir()
            (project / "zerochat.py").write_text("raise RuntimeError('backend del proyecto')\n", encoding="utf-8")
            source = (
                "import sys\n"
                "assert sys.argv == [__file__, '--run-file', '-']\n"
                "assert __name__ == '__main__'\n"
                "print('fuente')\n"
            )
            backend.write_text(source, encoding="utf-8")
            with patch.object(zerochat, "__file__", str(backend)):
                command = zerochat.zerochat_child_command("--run-file", "-")

            env = dict(os.environ)
            env.pop("PYTHONPYCACHEPREFIX", None)
            env.pop("PYTHONDONTWRITEBYTECODE", None)

            def launch(**options):
                result = subprocess.run(command, cwd=project, env={**env, **options},
                                        capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 0, result.stderr)
                return result.stdout.strip()

            self.assertEqual(launch(PYTHONDONTWRITEBYTECODE="1"), "fuente")
            self.assertFalse((root / "__pycache__").exists())
            self.assertEqual(launch(), "fuente")
            cache = Path(py_compile.compile(str(backend), doraise=True))
            # Cambia solo el cuerpo de la caché para distinguir su ejecución de la del fuente.
            header = cache.read_bytes()[:16]
            compiled = compile(source.replace("'fuente'", "'bytecode'"), str(backend), "exec")
            cache.write_bytes(header + marshal.dumps(compiled))
            self.assertEqual(launch(), "bytecode")
            cache.write_bytes(header + b"\x00")
            self.assertEqual(launch(), "fuente")
