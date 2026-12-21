import base64
import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from unittest.mock import patch

from backend import use_data_dir, zerochat


class ProjectFilesTest(unittest.TestCase):
    """Navegador de ficheros de la interfaz: zerochat/files/* no sale de la carpeta del proyecto."""

    def setUp(self):
        data_dir = use_data_dir(self)
        self.root = (data_dir / "proyecto").resolve()
        (self.root / "src").mkdir(parents=True)
        (self.root / "Docs").mkdir()
        (self.root / "README.md").write_text("# Hola\n", encoding="utf-8", newline="\n")
        (self.root / "src" / "main.py").write_text("print('hola')\n", encoding="utf-8", newline="\n")
        self.outside = (data_dir / "fuera").resolve()
        self.outside.mkdir()
        (self.outside / "secreto.txt").write_text("no\n", encoding="utf-8", newline="\n")
        self.ctx = zerochat.SecurityContext(self.root)

    def call(self, method, **params):
        result, error, _ = zerochat.dispatch_files(method, params, self.ctx)
        return result, error

    def test_lista_carpetas_primero_por_nombre_y_respeta_el_tope_de_entradas_en_el_borde(self):
        listing, error = self.call("zerochat/files/list")
        self.assertIsNone(error)
        self.assertEqual(listing["path"], "")
        self.assertEqual([(e["name"], e["type"]) for e in listing["entries"]],
                         [("Docs", "dir"), ("src", "dir"), ("README.md", "file")])
        readme = listing["entries"][2]
        self.assertEqual(readme["size"], 7)
        self.assertIsInstance(readme["modified"], int)
        self.assertIsNone(listing["entries"][0]["size"])
        nested, _ = self.call("zerochat/files/list", path="src")
        self.assertEqual((nested["path"], [e["name"] for e in nested["entries"]]), ("src", ["main.py"]))

        many = self.root / "muchos"
        many.mkdir()
        for i in range(4):
            (many / f"f{i}.txt").write_text("x", encoding="utf-8", newline="\n")
        for limit, truncated in ((4, False), (3, True)):
            with self.subTest(limit=limit), patch.object(zerochat, "MAX_LIST_ENTRIES", limit):
                listing, _ = self.call("zerochat/files/list", path="muchos")
                self.assertEqual((len(listing["entries"]), listing["total"], listing["truncated"]), (min(limit, 4), 4, truncated))

    def test_ninguna_ruta_sale_de_la_carpeta_del_proyecto(self):
        os.symlink(self.outside, self.root / "enlace-dir")
        os.symlink(self.outside / "secreto.txt", self.root / "enlace-fichero")
        os.symlink(self.root / "README.md", self.root / "enlace-interno")
        escapes = ["..", "../fuera", str(self.outside), "src/../../fuera", "enlace-dir", "~", "enlace-fichero"]
        for path in escapes:
            for method in ("zerochat/files/list", "zerochat/files/read", "zerochat/files/download"):
                with self.subTest(path=path, method=method):
                    result, error = self.call(method, path=path)
                    self.assertIsNone(result)
                    self.assertEqual(error["code"], -32602)
        # Un enlace que se queda dentro del proyecto sí se puede abrir.
        inner, error = self.call("zerochat/files/read", path="enlace-interno")
        self.assertIsNone(error)
        self.assertEqual(inner["text"], "# Hola\n")

    @unittest.skipIf(os.name == "nt", "Nombres literales de POSIX")
    def test_el_explorador_conserva_los_nombres_literales(self):
        for name, neighbour in ((" nota", "nota"), ("nota ", "nota"), ("a\\b", "b")):
            with self.subTest(name=name):
                (self.root / name).write_text("original", encoding="utf-8")
                other = self.root / neighbour
                other.write_text("vecino", encoding="utf-8")
                listing, _ = self.call("zerochat/files/list")
                self.assertIn(name, [entry["name"] for entry in listing["entries"]])
                opened, _ = self.call("zerochat/files/read", path=name)
                self.assertEqual(opened["text"], "original")
                _, error = self.call("zerochat/files/write", path=name, text="editado", expected=opened["sha256"])
                self.assertIsNone(error)
                self.assertEqual((self.root / name).read_text(encoding="utf-8"), "editado")
                self.assertEqual(self.call("zerochat/files/delete", path=name)[0], {"deleted": name})
                self.assertEqual(other.read_text(encoding="utf-8"), "vecino")

    def test_un_fichero_es_texto_salvo_binario_o_mayor_que_el_tope_de_la_vista(self):
        (self.root / "dato.bin").write_bytes(b"PNG\0\x01\x02")
        (self.root / "latin1.txt").write_bytes("canción".encode("latin-1"))
        # Un carácter de varios bytes partido en el borde del comienzo examinado no lo hace binario.
        cut = "a" * (zerochat.TEXT_SNIFF_BYTES - 1) + "ñ" + "b"
        (self.root / "partido.txt").write_text(cut, encoding="utf-8", newline="\n")
        text, _ = self.call("zerochat/files/read", path="src/main.py")
        self.assertEqual((text["binary"], text["text"], text["path"]), (False, "print('hola')\n", "src/main.py"))
        for name, binary in (("dato.bin", True), ("latin1.txt", True), ("partido.txt", False)):
            with self.subTest(name=name):
                result, _ = self.call("zerochat/files/read", path=name)
                self.assertEqual(result["binary"], binary)
                self.assertEqual("text" in result, not binary)

        (self.root / "grande.txt").write_text("a" * 10, encoding="utf-8", newline="\n")
        for limit, too_large in ((10, False), (9, True)):
            with self.subTest(limit=limit), patch.object(zerochat, "MAX_TEXT_VIEW_BYTES", limit):
                result, _ = self.call("zerochat/files/read", path="grande.txt")
                self.assertEqual((result.get("too_large", False), "text" in result), (too_large, not too_large))

    def test_la_descarga_por_paginas_reconstruye_el_fichero_y_respeta_su_tope(self):
        content = bytes(range(256)) * 5
        (self.root / "dato.bin").write_bytes(content)
        with patch.object(zerochat, "DOWNLOAD_PAGE_BYTES", 300):
            pieces, offset, done, version = [], 0, False, None
            while not done:
                page, error = self.call("zerochat/files/download", path="dato.bin", offset=offset, version=version)
                self.assertIsNone(error)
                pieces.append(base64.b64decode(page["data"]))
                offset, done, version = page["next"], page["done"], page["version"]
            self.assertEqual((b"".join(pieces), page["name"], page["size"]), (content, "dato.bin", len(content)))
        for offset in (-1, len(content) + 1, True, "0"):
            with self.subTest(offset=offset):
                self.assertEqual(self.call("zerochat/files/download", path="dato.bin", offset=offset)[1]["code"], -32602)
        for limit, allowed in ((len(content), True), (len(content) - 1, False)):
            with self.subTest(limit=limit), patch.object(zerochat, "MAX_DOWNLOAD_BYTES", limit):
                result, error = self.call("zerochat/files/download", path="dato.bin")
                self.assertEqual(error is None, allowed)

    def test_descargar_rechaza_un_fichero_reemplazado_del_mismo_tamano(self):
        target = self.root / "dato.bin"
        target.write_bytes(b"ABCD")
        with patch.object(zerochat, "DOWNLOAD_PAGE_BYTES", 2):
            first, _ = self.call("zerochat/files/download", path=target.name)
            other = self.root / "nuevo.bin"
            other.write_bytes(b"EFGH")
            other.replace(target)
            result, error = self.call("zerochat/files/download", path=target.name, offset=first["next"],
                                      version=first["version"])
            self.assertIsNone(result)
            self.assertEqual(error["code"], zerochat.FILE_CONFLICT_CODE)

    def test_dos_guardados_desde_la_misma_version_no_se_pisan(self):
        name = "README.md"
        opened, _ = self.call("zerochat/files/read", path=name)
        start = Barrier(2, timeout=5)

        def save(text):
            start.wait()
            return self.call("zerochat/files/write", path=name, text=text, expected=opened["sha256"])

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(save, ["primero", "segundo"]))
        self.assertEqual([error["code"] for _, error in outcomes if error], [zerochat.FILE_CONFLICT_CODE])
        winner = next(result for result, error in outcomes if error is None)
        current, _ = self.call("zerochat/files/read", path=name)
        self.assertEqual(winner["sha256"], current["sha256"])

    def test_guardar_exige_el_hash_leido_conserva_crlf_y_permisos_y_respeta_su_tope(self):
        script = self.root / "run.sh"
        script.write_bytes(b"echo uno\r\necho dos\r\n")
        os.chmod(script, 0o750)
        read, _ = self.call("zerochat/files/read", path="run.sh")
        # El textarea entrega LF: se vuelve a CRLF porque el fichero lo usaba.
        saved, error = self.call("zerochat/files/write", path="run.sh", text="echo uno\necho tres\n", expected=read["sha256"])
        self.assertIsNone(error)
        self.assertEqual(script.read_bytes(), b"echo uno\r\necho tres\r\n")
        self.assertEqual(os.stat(script).st_mode & 0o777, 0o750)
        self.assertEqual(saved["sha256"], self.call("zerochat/files/read", path="run.sh")[0]["sha256"])
        # Un fichero LF sigue en LF.
        readme, _ = self.call("zerochat/files/read", path="README.md")
        self.call("zerochat/files/write", path="README.md", text="# Adiós\n", expected=readme["sha256"])
        self.assertEqual((self.root / "README.md").read_bytes(), "# Adiós\n".encode("utf-8"))

        # Con el hash de antes (otro lo cambió entretanto) no se pisa y avisa con su código.
        result, error = self.call("zerochat/files/write", path="run.sh", text="x", expected=read["sha256"])
        self.assertIsNone(result)
        self.assertEqual(error["code"], zerochat.FILE_CONFLICT_CODE)
        self.assertEqual(script.read_bytes(), b"echo uno\r\necho tres\r\n")
        for params in ({"path": "nuevo.txt", "text": "x", "expected": "0"}, {"path": "src", "text": "x", "expected": "0"},
                       {"path": "README.md", "text": 1, "expected": saved["sha256"]}, {"path": "README.md", "text": "x"},
                       {"path": "../fuera/secreto.txt", "text": "x", "expected": "0"}):
            with self.subTest(params=params):
                self.assertEqual(self.call("zerochat/files/write", **params)[1]["code"], -32602)
        self.assertFalse((self.root / "nuevo.txt").exists())
        self.assertEqual((self.outside / "secreto.txt").read_text(encoding="utf-8"), "no\n")

        (self.root / "tope.txt").write_text("a", encoding="utf-8", newline="\n")
        with patch.object(zerochat, "MAX_TEXT_VIEW_BYTES", 10):
            for size, allowed in ((10, True), (11, False)):
                with self.subTest(size=size):
                    current, _ = self.call("zerochat/files/read", path="tope.txt")
                    result, error = self.call("zerochat/files/write", path="tope.txt", text="ñ" * (size // 2) + "b" * (size % 2), expected=current["sha256"])
                    self.assertEqual(error is None, allowed)
        self.assertEqual((self.root / "tope.txt").stat().st_size, 10)

    def test_borrar_no_sale_del_proyecto_ni_sigue_enlaces_y_una_carpeta_con_contenido_exige_su_ruta(self):
        delete = lambda path, **extra: self.call("zerochat/files/delete", path=path, **extra)
        os.symlink(self.outside, self.root / "enlace-dir")
        os.symlink(self.root / "README.md", self.root / "enlace-interno")
        for path in ("", ".", "src/..", str(self.root), "..", "../fuera/secreto.txt", "enlace-dir/secreto.txt", "no-existe"):
            with self.subTest(path=path):
                result, error = delete(path, confirmPath=path)
                self.assertIsNone(result)
                self.assertEqual(error["code"], -32602)
        self.assertTrue((self.outside / "secreto.txt").exists())

        # Un enlace se borra a sí mismo: su destino, dentro o fuera del proyecto, sigue en su sitio.
        self.assertEqual(delete("enlace-interno")[0], {"deleted": "enlace-interno"})
        self.assertEqual(delete("enlace-dir")[0], {"deleted": "enlace-dir"})
        self.assertTrue((self.root / "README.md").exists())
        self.assertTrue((self.outside / "secreto.txt").exists())
        self.assertEqual(delete("README.md")[0], {"deleted": "README.md"})
        self.assertEqual(delete("Docs")[0], {"deleted": "Docs"})
        self.assertFalse((self.root / "README.md").exists() or (self.root / "Docs").exists())

        # Carpeta con contenido: solo con su ruta relativa exacta; rmtree no sigue el enlace que lleva dentro.
        (self.root / "src" / "sub").mkdir()
        os.symlink(self.outside, self.root / "src" / "sub" / "fuera")
        for confirm in (None, "", "src/", "SRC", str(self.root / "src")):
            with self.subTest(confirm=confirm):
                self.assertEqual(delete("src", confirmPath=confirm)[1]["code"], -32602)
                self.assertTrue((self.root / "src" / "main.py").exists())
        self.assertEqual(delete("src", confirmPath="src")[0], {"deleted": "src"})
        self.assertFalse((self.root / "src").exists())
        self.assertTrue((self.outside / "secreto.txt").exists())

    def test_el_runner_no_puede_usar_el_navegador_de_ficheros(self):
        grant = zerochat.TokenGrant(token="t", kind="runner", date="2026-11-14", created_at=0.0, run_id="r", conversation_id="c")
        for method in ("zerochat/files/list", "zerochat/files/read", "zerochat/files/download", "zerochat/files/write",
                       "zerochat/files/delete"):
            with self.subTest(method=method):
                self.assertFalse(grant.allows(method, {}))


if __name__ == "__main__":
    unittest.main()
