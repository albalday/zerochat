import json
import unittest

from backend import use_data_dir, zerochat


def new_branch(name, documents):
    """Rama con documentos {doc_id: [contenido de cada fragmento]} ya publicados."""
    branch_id = zerochat.rag_create_branch({"name": name})["id"]
    for doc_id, contents in documents.items():
        zerochat.rag_begin_document(branch_id, {"id": doc_id, "title": f"{doc_id}.pdf"})
        zerochat.rag_append_document(branch_id, doc_id, [
            {"order": i, "title": f"S{i}", "content": content} for i, content in enumerate(contents)
        ], [])
        zerochat.rag_commit_document(branch_id, doc_id)
    return branch_id


class KnowledgeToolsTest(unittest.TestCase):
    def setUp(self):
        use_data_dir(self)
        self.ctx = zerochat.SecurityContext(workspace_dir=zerochat.get_no_project_dir().resolve())

    def activate(self, *branch_ids):
        zerochat.save_project_environment(self.ctx.key, {"serverRagBranchIds": list(branch_ids)})

    def call(self, name, **args):
        result, err, _ = zerochat.dispatch_local("tools/call", {"name": name, "arguments": args}, self.ctx)
        self.assertIsNone(err)
        self.assertNotIn("awaitingApproval", result, "Solo leen las ramas activadas: no piden permiso")
        return result["content"][0]["text"]

    def test_seleccion_por_proyecto_validada_con_tope_y_limpiada_al_borrar_la_rama(self):
        self.assertIn("No server knowledge branches", self.call("knowledge_search", query="x"))
        with self.assertRaises(ValueError):
            zerochat.save_project_environment(self.ctx.key, {"serverRagBranchIds": ["../fuera"]})
        ids = [f"branch_{i}" for i in range(zerochat.MAX_PROJECT_RAG_BRANCHES)]
        zerochat.save_project_environment(self.ctx.key, {"serverRagBranchIds": ids})
        with self.assertRaises(ValueError):
            zerochat.save_project_environment(self.ctx.key, {"serverRagBranchIds": [*ids, "branch_extra"]})

        branch_id = new_branch("Manuales", {"doc_a": ["procesador"]})
        self.activate(branch_id, "branch_borrada")
        self.assertIn("doc_a:chunk:0", self.call("knowledge_search", query="procesador"), "Una rama que no existe se ignora")
        _, err, _ = zerochat.dispatch_local("zerochat/rag/branches/delete", {"branchId": branch_id}, self.ctx)
        self.assertIsNone(err)
        self.assertEqual(zerochat.get_project_environment(self.ctx.key)["serverRagBranchIds"], ["branch_borrada"])

    def test_busqueda_mezcla_ramas_filtra_por_documento_y_acota_resultados(self):
        docs = {f"doc_{i}": [f"turbina eólica parte {j}" for j in range(4)] for i in range(7)}
        first = new_branch("Energía", docs)
        second = new_branch("Otra", {"doc_otra": ["Turbinas y TURBINA"]})
        self.activate(first, second)

        text = self.call("knowledge_search", query="turbina", limit=zerochat.KNOWLEDGE_MAX_RESULTS)
        self.assertIn(f"{zerochat.KNOWLEDGE_MAX_RESULTS} results", text)
        self.assertIn("[branch: Otra]", text)
        over = self.call("knowledge_search", query="turbina", limit=zerochat.KNOWLEDGE_MAX_RESULTS + 1)
        self.assertIn(f"{zerochat.KNOWLEDGE_MAX_RESULTS} results", over)
        self.assertEqual(text.count("chunk_id: doc_0:"), zerochat.KNOWLEDGE_RESULTS_PER_DOCUMENT)

        only = self.call("knowledge_search", query="eolica", document="doc_3")
        self.assertEqual(only.count("chunk_id: doc_3:"), 4, "Sin tilde también encuentra; con un documento no hay tope por documento")
        self.assertNotIn("doc_1:", only)
        self.assertIn("0 results", self.call("knowledge_search", query="inexistente"))

    def test_lectura_con_vecinos_acotados_y_tope_de_caracteres_en_el_borde(self):
        def header(doc_id, order):
            return len(f"--- {doc_id}:chunk:{order} · S{order} ---\n")

        cap = zerochat.KNOWLEDGE_READ_MAX_CHARS
        exact_second = cap - header("doc_n", 0) - 30000 - header("doc_n", 1)
        branch_id = new_branch("Lectura", {
            "doc_v": [f"parte {i}" for i in range(10)],
            "doc_n": ["a" * 30000, "b" * exact_second],
            "doc_m": ["a" * 30000, "b" * (exact_second + 1)],
        })
        self.activate(branch_id)

        text = self.call("knowledge_read", chunk_id="doc_v:chunk:5", before=zerochat.KNOWLEDGE_READ_MAX_NEIGHBORS + 1, after=1)
        self.assertIn("chunks 2-6 of 0-9", text)
        self.assertIn("next: doc_v:chunk:7", text)
        self.assertIn("parte 0", self.call("knowledge_read", chunk_id="doc_v"))

        self.assertNotIn("[truncated", self.call("knowledge_read", chunk_id="doc_n", after=1))
        self.assertIn(f"[truncated at {cap} characters", self.call("knowledge_read", chunk_id="doc_m", after=1))
        self.assertIn("is not in the active", self.call("knowledge_read", chunk_id="doc_x:chunk:0"))

    def test_catalogo_acotado_con_aviso_e_imagen_como_evidencia_visual(self):
        branch_id = new_branch("Catálogo", {f"doc_{i:03}": ["x"] for i in range(zerochat.KNOWLEDGE_LIST_MAX)})
        self.activate(branch_id)
        self.assertNotIn("more documents not shown", self.call("knowledge_documents"))
        zerochat.rag_begin_document(branch_id, {"id": "doc_extra", "title": "extra.pdf"})
        zerochat.rag_append_document(branch_id, "doc_extra", [{"order": 0, "content": "x"}],
                                     [{"id": "img_1", "dataUrl": "data:image/png;base64,iVBORw0KGgo=", "label": "Logo"}])
        zerochat.rag_commit_document(branch_id, "doc_extra")
        listing = self.call("knowledge_documents")
        self.assertIn("[... 1 more documents not shown", listing)
        self.assertIn("doc_extra", self.call("knowledge_documents", filter="EXTRA"))

        image = json.loads(self.call("knowledge_image", ref="rag-image://doc_extra:img_1"))
        self.assertEqual((image["mime_type"], image["image_base64"], image["label"]), ("image/png", "iVBORw0KGgo=", "Logo"))


if __name__ == "__main__":
    unittest.main()
