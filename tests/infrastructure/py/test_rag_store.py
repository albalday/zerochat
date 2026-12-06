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

        zerochat.rag_update_branch(branch_id, {"name": "n" * zerochat.RAG_MAX_NAME_CHARS})
        with self.assertRaises(ValueError):
            zerochat.rag_update_branch(branch_id, {"name": "n" * (zerochat.RAG_MAX_NAME_CHARS + 1)})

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


if __name__ == "__main__":
    unittest.main()
