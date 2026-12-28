import importlib.util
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

            def launch(cmd=command, **options):
                result = subprocess.run(cmd, cwd=project, env={**env, **options},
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

            # Caché truncada (EOFError): arranca desde el fuente y regenera una caché válida.
            cache.write_bytes(header + b"\x00")
            self.assertEqual(launch(), "fuente")
            self.assertIsNotNone(marshal.loads(cache.read_bytes()[16:]))

            # Caché con estructura de CodeType corrupta (SystemError/TypeError): también se recupera y repara.
            valid_body = cache.read_bytes()[16:]
            corrupt_body = valid_body[:5] + b"i\x00\x00\x00\x00" + valid_body[10:]
            cache.write_bytes(header + corrupt_body)
            self.assertEqual(launch(), "fuente")
            self.assertIsNotNone(marshal.loads(cache.read_bytes()[16:]))

            # Caché dañada en carpeta de solo lectura: compila el fuente sin fallar al intentar borrarla.
            if os.name != "nt" and os.geteuid() != 0:
                cache.write_bytes(header + corrupt_body)
                cache.parent.chmod(0o500)
                try:
                    self.assertEqual(launch(), "fuente")
                finally:
                    cache.parent.chmod(0o700)

            # Ejecutable standalone renombrado sin extensión .py.
            extensionless = root / "zerochat"
            extensionless.write_text(source, encoding="utf-8")
            with patch.object(zerochat, "__file__", str(extensionless)):
                ext_cmd = zerochat.zerochat_child_command("--run-file", "-")
            self.assertEqual(launch(ext_cmd), "fuente")
            self.assertTrue(Path(importlib.util.cache_from_source(str(extensionless))).is_file())
