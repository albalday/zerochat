import os
import stat
import unittest

from backend import use_data_dir, zerochat


def rpc(method, params):
    ctx = zerochat.SecurityContext(workspace_dir=zerochat.get_no_project_dir().resolve())
    return zerochat.dispatch_local(method, params, ctx)


def upload(branch_id, doc_id, chunks, images=(), replace_id=None, title="manual.pdf"):
    zerochat.rag_begin_document(branch_id, {"id": doc_id, "title": title, "fileType": "pdf", "fileSize": 10}, replace_id)
    zerochat.rag_append_document(branch_id, doc_id, list(chunks), list(images))
    return zerochat.rag_commit_document(branch_id, doc_id)


def chunk(order, content="texto"):
    return {"order": order, "title": f"S{order}", "content": content}


class RagStoreTest(unittest.TestCase):
    def setUp(self):
        self.data_dir = use_data_dir(self)

    def test_una_base_por_rama_autocontenida_con_permisos_privados_y_borrado_por_fichero(self):
        branch = zerochat.rag_create_branch({"name": " Manuales ", "description": "Docs", "language": "english"})
        path = zerochat.get_rag_dir() / f"{branch['id']}.db"
        self.assertTrue(path.exists())
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(zerochat.get_rag_dir().stat().st_mode), 0o700)
        self.assertEqual((branch["name"], branch["language"]), ("Manuales", "english"))
        updated = zerochat.rag_update_branch(branch["id"], {"description": "Otra"})
        self.assertEqual((updated["name"], updated["description"]), ("Manuales", "Otra"))
        self.assertEqual([b["id"] for b in zerochat.rag_list_branches()], [branch["id"]])
        self.assertTrue(zerochat.rag_delete_branch(branch["id"]))
        self.assertFalse(path.exists())
        self.assertIsNone(zerochat.rag_get_branch(branch["id"]))
        self.assertEqual(zerochat.rag_list_branches(), [])

    def test_id_legible_del_nombre_sin_colision_y_db_copiado_sin_nombre(self):
        names = ("Manuales Técnicos", "manuales  técnicos!", "Manuales técnicos", "日本語")
        ids = [zerochat.rag_create_branch({"name": name})["id"] for name in names]
        self.assertEqual(ids, ["manuales-tecnicos", "manuales-tecnicos-2", "manuales-tecnicos-3", "branch"])
        cap = zerochat.RAG_SLUG_MAX_CHARS
        self.assertEqual(zerochat.rag_create_branch({"name": "a" * cap})["id"], "a" * cap)
        self.assertEqual(zerochat.rag_create_branch({"name": "a" * (cap + 1)})["id"], "a" * cap + "-2")
        # Un .db copiado a mano con otro nombre de fichero y sin nombre en meta se lista con el nombre del fichero.
        copy = zerochat.get_rag_dir() / "copia_a_mano.db"
        copy.write_bytes((zerochat.get_rag_dir() / "branch.db").read_bytes())
        with zerochat.open_rag_branch("copia_a_mano") as conn:
            conn.execute("DELETE FROM meta WHERE key = 'name';")
        self.assertEqual(zerochat.rag_get_branch("copia_a_mano")["name"], "copia_a_mano")

    def test_ids_que_saldrian_de_la_carpeta_se_rechazan(self):
        for bad in ("../x", "a/b", "", "x" * 81, None, "a.db"):
            _, err, _ = rpc("zerochat/rag/branches/delete", {"branchId": bad})
            self.assertEqual(err["code"], -32602, bad)
        _, err, _ = rpc("zerochat/rag/documents/list", {"branchId": "branch_inexistente"})
        self.assertEqual(err["code"], -32602)

    def test_subida_por_partes_solo_publica_al_confirmar_y_el_reemplazo_es_atomico(self):
        branch_id = zerochat.rag_create_branch({"name": "R"})["id"]
        zerochat.rag_begin_document(branch_id, {"id": "doc_a", "title": "a.pdf", "fileType": "pdf"})
        zerochat.rag_append_document(branch_id, "doc_a", [chunk(0, "uno")], [])
        zerochat.rag_append_document(branch_id, "doc_a", [chunk(1, "dos")],
                                     [{"id": "img_1", "dataUrl": "data:image/png;base64,AA", "label": "L"}])
        self.assertEqual(zerochat.rag_list_documents(branch_id), [], "A medio subir no se ve")
        self.assertIsNone(zerochat.rag_find_image("doc_a", "img_1"), "A medio subir su imagen no se sirve")
        document = zerochat.rag_commit_document(branch_id, "doc_a")
        self.assertEqual((document["chunkCount"], document["imageCount"]), (2, 1))
        result, err, _ = rpc("zerochat/rag/images/get", {"documentId": "doc_a", "imageId": "img_1"})
        self.assertIsNone(err)
        self.assertEqual(result["image"]["label"], "L", "La referencia rag-image:// no nombra la rama: se busca en todas")
        _, err, _ = rpc("zerochat/rag/images/get", {"documentId": "doc_a", "imageId": "../x"})
        self.assertEqual(err["code"], -32602)
        self.assertEqual(zerochat.rag_find_document_by_path(branch_id, "a.pdf")["id"], "doc_a")

        upload(branch_id, "doc_b", [chunk(0, "nuevo")], replace_id="doc_a", title="a.pdf")
        self.assertEqual([d["id"] for d in zerochat.rag_list_documents(branch_id)], ["doc_b"])
        with zerochat.open_rag_branch(branch_id) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chunks;").fetchone()[0], 1)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM images;").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH 'uno';").fetchall(), [])

        with self.assertRaises(ValueError):
            zerochat.rag_begin_document(branch_id, {"id": "doc_c", "title": "c"}, "doc_inexistente")
        zerochat.rag_begin_document(branch_id, {"id": "doc_vacio", "title": "v"})
        with self.assertRaises(ValueError):
            zerochat.rag_commit_document(branch_id, "doc_vacio")
        self.assertTrue(zerochat.rag_delete_document(branch_id, "doc_b"))
        self.assertFalse(zerochat.rag_delete_document(branch_id, "doc_b"))

    def test_topes_por_documento_en_el_borde_exacto(self):
        branch_id = zerochat.rag_create_branch({"name": "Topes"})["id"]
        upload(branch_id, "doc_max", [chunk(0, "x" * zerochat.RAG_MAX_CHUNK_CHARS)])
        zerochat.rag_begin_document(branch_id, {"id": "doc_over", "title": "o"})
        with self.assertRaises(ValueError):
            zerochat.rag_append_document(branch_id, "doc_over", [chunk(0, "x" * (zerochat.RAG_MAX_CHUNK_CHARS + 1))], [])

        many = [chunk(i) for i in range(zerochat.RAG_MAX_DOCUMENT_CHUNKS)]
        self.assertEqual(upload(branch_id, "doc_chunks", many)["chunkCount"], zerochat.RAG_MAX_DOCUMENT_CHUNKS)
        zerochat.rag_begin_document(branch_id, {"id": "doc_chunks_over", "title": "c"})
        zerochat.rag_append_document(branch_id, "doc_chunks_over", many, [])
        with self.assertRaises(ValueError):
            zerochat.rag_append_document(branch_id, "doc_chunks_over", [chunk(zerochat.RAG_MAX_DOCUMENT_CHUNKS)], [])

        images = [{"id": f"img_{i}", "dataUrl": "data:image/png;base64,AA"} for i in range(zerochat.RAG_MAX_DOCUMENT_IMAGES)]
        self.assertEqual(upload(branch_id, "doc_imgs", [chunk(0)], images)["imageCount"], zerochat.RAG_MAX_DOCUMENT_IMAGES)
        zerochat.rag_begin_document(branch_id, {"id": "doc_imgs_over", "title": "i"})
        with self.assertRaises(ValueError):
            zerochat.rag_append_document(branch_id, "doc_imgs_over", [chunk(0)],
                                         [*images, {"id": "img_extra", "dataUrl": "data:image/png;base64,AA"}])

        zerochat.rag_update_branch(branch_id, {"name": "n" * zerochat.RAG_MAX_NAME_CHARS, "description": "d" * zerochat.RAG_MAX_DESCRIPTION_CHARS})
        with self.assertRaises(ValueError):
            zerochat.rag_update_branch(branch_id, {"name": "n" * (zerochat.RAG_MAX_NAME_CHARS + 1)})
        with self.assertRaises(ValueError):
            zerochat.rag_update_branch(branch_id, {"description": "d" * (zerochat.RAG_MAX_DESCRIPTION_CHARS + 1)})
        upload(branch_id, "doc_title_max", [chunk(0)], title="t" * zerochat.RAG_MAX_TITLE_CHARS)
        with self.assertRaises(ValueError):
            zerochat.rag_begin_document(branch_id, {"id": "doc_title_over", "title": "t" * (zerochat.RAG_MAX_TITLE_CHARS + 1)})

    def test_subidas_caducadas_permisos_y_fichero_corrupto(self):
        branch_id = zerochat.rag_create_branch({"name": "Limpieza"})["id"]
        zerochat.rag_begin_document(branch_id, {"id": "doc_stale", "title": "stale.pdf"})
        zerochat.rag_append_document(branch_id, "doc_stale", [chunk(0, "viejo")], [{"id": "img_s", "dataUrl": "data:image/png;base64,AA"}])
        zerochat.rag_begin_document(branch_id, {"id": "doc_fresh", "title": "fresh.pdf"})
        with zerochat.open_rag_branch(branch_id) as conn:
            conn.execute("UPDATE documents SET updated_at = updated_at - ? WHERE id = 'doc_stale';", (zerochat.RAG_UPLOAD_STALE_MS + 1000,))
        zerochat.rag_begin_document(branch_id, {"id": "doc_new", "title": "new.pdf"})
        with zerochat.open_rag_branch(branch_id) as conn:
            ids = {row["id"] for row in conn.execute("SELECT id FROM documents;")}
            self.assertEqual(ids, {"doc_fresh", "doc_new"})
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chunks WHERE document_id = 'doc_stale';").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM images WHERE document_id = 'doc_stale';").fetchone()[0], 0)

        db_path = zerochat.get_rag_dir() / f"{branch_id}.db"
        if os.name != "nt":
            db_path.chmod(0o644)
            self.assertIsNotNone(zerochat.rag_get_branch(branch_id))
            self.assertEqual(stat.S_IMODE(db_path.stat().st_mode), 0o600)
        corrupt = zerochat.get_rag_dir() / "branch_corrupta.db"
        corrupt.write_bytes(b"not sqlite")
        self.assertIsNone(zerochat.rag_get_branch("branch_corrupta"))

    def test_lectura_por_paginas_acotadas(self):
        branch_id = zerochat.rag_create_branch({"name": "Lectura"})["id"]
        big = "x" * (zerochat.RAG_MAX_CHUNK_CHARS - 10)
        count = zerochat.RAG_PART_MAX_BYTES // len(big) + 2
        upload(branch_id, "doc_big", [chunk(i, big) for i in range(count)])
        items, offset = [], 0
        while offset is not None:
            result, err, _ = rpc("zerochat/rag/documents/read",
                                 {"branchId": branch_id, "documentId": "doc_big", "kind": "chunks", "offset": offset})
            self.assertIsNone(err)
            self.assertLessEqual(sum(len(item["content"]) for item in result["items"]), zerochat.RAG_PART_MAX_BYTES)
            items.extend(result["items"])
            offset = result["nextOffset"]
        self.assertEqual([item["order"] for item in items], list(range(count)))

    def test_descripcion_de_imagen_en_fragmentos_fts_y_recuentos(self):
        branch_id = zerochat.rag_create_branch({"name": "Imágenes"})["id"]
        ref = "![Figura](rag-image://doc_a:img_1)"
        png = {"dataUrl": "data:image/png;base64,AAAA"}
        upload(branch_id, "doc_a", [chunk(0, f"Antes\n{ref}\nDespués"), chunk(1, f"Solape {ref}"), chunk(2, "sin imagen")],
               [{"id": "img_1", **png}, {"id": "img_2", "dataUrl": "data:image/png;base64,BBBB"}])
        upload(branch_id, "doc_b", [chunk(0, "Otro ![x](rag-image://doc_b:img_9)")], [{"id": "img_9", **png}])
        # Una rama anterior a las descripciones las recibe al describir o contar.
        with zerochat.open_rag_branch(branch_id) as conn:
            conn.executescript("DROP TABLE image_descriptions; DROP TRIGGER chunks_au;")
        self.assertEqual(rpc("zerochat/rag/images/stats", {"branchId": branch_id})[0], {"images": 3, "described": 0})

        target = zerochat.rag_image_for_description(branch_id, "doc_a", "img_1")
        self.assertEqual((target["documentTitle"], target["image"]["id"], target["known"]), ("manual.pdf", "img_1", None))
        self.assertIn("Antes", target["context"])
        self.assertEqual(zerochat.rag_describe_image(branch_id, "doc_a", "img_1", "Gráfico de  ventas\npor región", "qwen"), {"chunks": 2})
        self.assertEqual(zerochat.rag_describe_image(branch_id, "doc_a", "img_1", "Gráfico de cohetes", "qwen"), {"chunks": 2})
        with zerochat.open_rag_branch(branch_id) as conn:
            content = conn.execute("SELECT content FROM chunks WHERE id = 'doc_a:chunk:0';").fetchone()[0]
            self.assertEqual(content, f"Antes\n{ref}\n[Image description: Gráfico de cohetes]\nDespués")
            hits = [row[0] for row in conn.execute("SELECT c.id FROM chunks_fts JOIN chunks c ON c.rowid = chunks_fts.rowid"
                                                   " WHERE chunks_fts MATCH 'cohetes' ORDER BY c.id;")]
            self.assertEqual(hits, ["doc_a:chunk:0", "doc_a:chunk:1"])
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chunks_fts WHERE chunks_fts MATCH 'ventas';").fetchone()[0], 0)

        # Otra imagen idéntica de la rama ya trae su descripción; las descritas salen de las pendientes.
        self.assertEqual(zerochat.rag_image_for_description(branch_id, "doc_b", "img_9")["known"], {"text": "Gráfico de cohetes", "model": "qwen"})
        pending = zerochat.rag_pending_images(branch_id, 0)
        self.assertEqual([(item["documentId"], item["imageId"]) for item in pending["items"]], [("doc_a", "img_2"), ("doc_b", "img_9")])
        self.assertIsNone(pending["nextCursor"])
        self.assertEqual(zerochat.rag_image_stats(branch_id), {"images": 3, "described": 1})
        zerochat.rag_delete_document(branch_id, "doc_a")
        self.assertEqual(zerochat.rag_image_stats(branch_id), {"images": 1, "described": 0})
        with self.assertRaises(zerochat.RagNotFoundError):
            zerochat.rag_describe_image(branch_id, "doc_a", "img_1", "x", "qwen")

    def test_topes_de_descripciones_en_el_borde_exacto(self):
        branch_id = zerochat.rag_create_branch({"name": "Topes"})["id"]
        ref = "![F](rag-image://doc_a:img_0)"
        images = [{"id": f"img_{i}", "dataUrl": f"data:image/png;base64,{i}"} for i in range(zerochat.RAG_MAX_DOCUMENT_IMAGES)]
        upload(branch_id, "doc_a", [chunk(0, ref)], images)
        upload(branch_id, "doc_b", [chunk(0)], [{"id": "img_x", "dataUrl": "data:image/png;base64,x"}])
        page = zerochat.rag_pending_images(branch_id, 0)
        self.assertEqual(len(page["items"]), zerochat.RAG_PENDING_PAGE_SIZE)
        self.assertIsNotNone(page["nextCursor"], "N+1 pendientes: hay otra página")
        rest = zerochat.rag_pending_images(branch_id, page["nextCursor"])
        self.assertEqual(([item["imageId"] for item in rest["items"]], rest["nextCursor"]), (["img_x"], None))

        limit = zerochat.RAG_MAX_IMAGE_DESCRIPTION_CHARS
        mark = zerochat.RAG_TRUNCATION_MARK
        saved = lambda: zerochat.rag_image_for_description(branch_id, "doc_a", "img_0")["known"]["text"]
        zerochat.rag_describe_image(branch_id, "doc_a", "img_0", "d" * limit, "m" * zerochat.RAG_MAX_DESCRIPTION_MODEL_CHARS)
        self.assertEqual(saved(), "d" * limit, "Justo en el tope se guarda entera")
        # Una más se recorta por la última palabra que cabe con la marca; sin espacios, al tope con la marca.
        words = "ab " * (limit // 3) + "cde"
        zerochat.rag_describe_image(branch_id, "doc_a", "img_0", words, "m")
        self.assertEqual((len(words), saved()), (limit + 1, " ".join(words.split()[:-1]) + mark))
        zerochat.rag_describe_image(branch_id, "doc_a", "img_0", "d" * (limit + 1), "m")
        self.assertEqual(saved(), "d" * (limit - len(mark)) + mark)
        with self.assertRaises(ValueError):
            zerochat.rag_describe_image(branch_id, "doc_a", "img_0", "d", "m" * (zerochat.RAG_MAX_DESCRIPTION_MODEL_CHARS + 1))
        # El fragmento con la descripción no pasa de RAG_MAX_CHUNK_CHARS: justo en el tope entra, uno más no.
        line = len("\n[Image description: ]")
        filler = zerochat.RAG_MAX_CHUNK_CHARS - len(ref) - line - 1
        upload(branch_id, "doc_c", [chunk(0, "f" * filler + ref.replace("doc_a", "doc_c"))],
               [{"id": "img_0", "dataUrl": "data:image/png;base64,c"}])
        zerochat.rag_describe_image(branch_id, "doc_c", "img_0", "x", "m")
        with self.assertRaises(ValueError):
            zerochat.rag_describe_image(branch_id, "doc_c", "img_0", "xy", "m")


if __name__ == "__main__":
    unittest.main()
