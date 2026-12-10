import base64
import json
import unittest

from backend import use_data_dir, zerochat


def new_branch(name, documents, *, description="", language="spanish"):
    """Rama con documentos {doc_id: [contenido de cada fragmento]} ya publicados."""
    branch_id = zerochat.rag_create_branch({"name": name, "description": description, "language": language})["id"]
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

        # Guiones bajos se parten como en unicode61, un documento grande no eclipsa a otro y la cobertura de términos gana al ruido.
        big_branch = new_branch("Finanzas", {
            "doc_gigante": ["balance turbina turbina"] * 30,
            "AMD_2015_10K": ["ingresos de AMD en 2024 turbina"],
        }, language="spanish", description="Informes financieros")
        noise_branch = new_branch("Recetas", {
            "doc_receta": ["sopa de verduras en 2024"] * 5,
        }, language="spanish")
        self.activate(big_branch, noise_branch)
        self.assertIn("AMD_2015_10K:chunk:0", self.call("knowledge_search", query="AMD_10K"), "Guion bajo partido en términos")
        diverse = self.call("knowledge_search", query="turbina", limit=4)
        self.assertEqual(diverse.count("chunk_id: doc_gigante:"), 3)
        self.assertIn("chunk_id: AMD_2015_10K:0".replace(":0", ":chunk:0"), diverse, "Un documento largo no oculta al segundo")
        coverage = self.call("knowledge_search", query="ingresos de amd en 2024", limit=2)
        self.assertTrue(coverage.splitlines()[1].startswith("1. AMD_2015_10K.pdf"), "Más términos acertados ganan al ruido de otra rama")

        # Prefijo desde KNOWLEDGE_PREFIX_MIN_CHARS letras, sin la marca de plural; más corto o con cifras, exacto.
        prefix_branch = new_branch("Prefijos", {
            "doc_contrato": ["el contrato de alquiler"],
            "doc_canciones": ["canción popular", "canciones de cuna"],
            "doc_cortos": ["gatos y base en 20245"],
        })
        self.activate(prefix_branch)
        self.assertIn("doc_contrato:chunk:0", self.call("knowledge_search", query="contratos"), "El plural encuentra el singular")
        self.assertEqual(self.call("knowledge_search", query="CANCIONES").count("chunk_id: doc_canciones:"), 2,
                         "Sin «-es» ni tilde encuentra el singular y el plural")
        self.assertIn("doc_cortos:chunk:0", self.call("knowledge_search", query="gato"), "Con 4 letras, prefijo")
        self.assertIn("0 results", self.call("knowledge_search", query="gat"), "Con 3 letras, exacto")
        self.assertIn("0 results", self.call("knowledge_search", query="2024"), "Con cifras, exacto")
        self.assertIn("doc_cortos:chunk:0", self.call("knowledge_search", query="bases"),
                      "Sin «-es», «bas» queda por debajo del mínimo: solo se quita la «-s»")
        result, _, _ = zerochat.dispatch_local("zerochat/rag/search", {"query": "contratos alquileres"}, self.ctx)
        self.assertEqual([(hit["chunkId"], hit["matched"]) for hit in result["hits"]], [("doc_contrato:chunk:0", 2)],
                         "Un término cubierto por prefijo cuenta como acertado")

        # Un año de 4 cifras pegado a letras se busca por partes; con 3 cifras, o sin letras, el término sigue entero.
        year_branch = new_branch("Años", {"doc_fiscal": ["ingresos del ejercicio fiscal 2018"], "doc_trimestre": ["ventas 2024 q1"],
                                          "doc_codigo": ["modelo fy201"]})
        self.activate(year_branch)
        self.assertIn("doc_fiscal:chunk:0", self.call("knowledge_search", query="FY2018"))
        self.assertIn("doc_trimestre:chunk:0", self.call("knowledge_search", query="2024Q1"))
        self.assertIn("doc_codigo:chunk:0", self.call("knowledge_search", query="FY201"), "Con 3 cifras no se parte")

        # Tope KNOWLEDGE_MAX_QUERY_TERMS en N y N+1.
        cap_terms = zerochat.KNOWLEDGE_MAX_QUERY_TERMS
        term_branch = new_branch("TopesTerminos", {
            "doc_n": [f"tok{cap_terms - 1}"],
            "doc_over": [f"tok{cap_terms}"],
        })
        self.activate(term_branch)
        q_exact = " ".join(f"tok{i}" for i in range(cap_terms))
        q_over = f"{q_exact} tok{cap_terms}"
        self.assertIn("doc_n:chunk:0", self.call("knowledge_search", query=q_exact))
        self.assertNotIn("doc_over:chunk:0", self.call("knowledge_search", query=q_over))

    def test_busqueda_y_catalogo_en_datos_para_mezclar_en_el_navegador(self):
        def rpc(method, params):
            return zerochat.dispatch_local(method, params, self.ctx)

        first = new_branch("Energía", {"doc_a": ["turbina eólica", "turbina"]})
        second = new_branch("Otra", {"doc_b": ["turbina"]})
        self.assertEqual(rpc("zerochat/rag/search", {"query": "turbina"})[0], {"branches": [], "hits": []})
        self.activate(first, second)
        result, err, _ = rpc("zerochat/rag/search", {"query": "turbina eolica", "limit": 2})
        self.assertIsNone(err)
        self.assertEqual([branch["name"] for branch in result["branches"]], ["Energía", "Otra"])
        self.assertEqual([(hit["chunkId"], hit["branch"], hit["rank"], hit["matched"]) for hit in result["hits"]],
                         [("doc_a:chunk:0", "Energía", 1, 2), ("doc_b:chunk:0", "Otra", 1, 1)])
        self.assertEqual(rpc("zerochat/rag/search", {"query": " , "})[1]["code"], -32602)
        self.assertEqual(rpc("zerochat/rag/search", {"query": 3})[1]["code"], -32602)
        cap = zerochat.KNOWLEDGE_MAX_QUERY_CHARS
        self.assertIsNone(rpc("zerochat/rag/search", {"query": "turbina".ljust(cap)})[1])
        self.assertIn(f"cannot exceed {cap}", rpc("zerochat/rag/search", {"query": "turbina".ljust(cap + 1)})[1]["message"])
        documents, err, _ = rpc("zerochat/rag/documents", {"filter": "DOC_B"})
        self.assertIsNone(err)
        self.assertEqual((documents["total"], [(doc["id"], doc["branch"]) for doc in documents["documents"]]), (1, [("doc_b", "Otra")]))

    def test_lectura_con_vecinos_acotados_y_tope_de_caracteres_en_el_borde(self):
        def header(doc_id, order):
            return len(f"--- {doc_id}:chunk:{order} · S{order} ---\n")

        cap = zerochat.KNOWLEDGE_READ_MAX_CHARS
        exact_second = cap - header("doc_n", 0) - 30000 - len(zerochat.KNOWLEDGE_CHUNK_SEPARATOR) - header("doc_n", 1)
        branch_id = new_branch("Lectura", {
            "doc_v": [f"parte {i}" for i in range(10)],
            "doc_n": ["a" * 30000, "b" * exact_second],
            "doc_m": ["a" * 30000, "b" * (exact_second + 1)],
        })
        self.activate(branch_id)

        text = self.call("knowledge_read", chunk_id="doc_v:chunk:5", before=zerochat.KNOWLEDGE_READ_MAX_NEIGHBORS + 1, after=1)
        self.assertIn("chunks 2-6 of 0-9", text)
        self.assertIn("next: doc_v:chunk:7", text)
        self.assertIn(zerochat.KNOWLEDGE_CHUNK_SEPARATOR, text)
        self.assertIn("parte 0", self.call("knowledge_read", chunk_id="doc_v"))
        for alias in ("doc_v#5", "doc_v/5", "doc_v:5"):
            self.assertIn("parte 5", self.call("knowledge_read", chunk_id=alias))

        self.assertNotIn("[truncated", self.call("knowledge_read", chunk_id="doc_n", after=1))
        self.assertIn(f"[truncated at {cap} characters", self.call("knowledge_read", chunk_id="doc_m", after=1))
        self.assertIn("is not in the active", self.call("knowledge_read", chunk_id="doc_x:chunk:0"))

    def test_catalogo_acotado_con_aviso_e_imagen_como_evidencia_visual(self):
        branch_id = new_branch("Catálogo", {f"doc_{i:03}": ["x"] for i in range(zerochat.KNOWLEDGE_LIST_MAX)},
                               description="Guías técnicas", language="english")
        self.activate(branch_id)
        catalog = self.call("knowledge_documents")
        self.assertNotIn("more documents not shown", catalog)
        self.assertIn("Catálogo (english — Guías técnicas)", catalog)
        zerochat.rag_begin_document(branch_id, {"id": "doc_extra", "title": "extra.pdf"})
        zerochat.rag_append_document(branch_id, "doc_extra", [{"order": 0, "content": "x"}],
                                     [{"id": "img_1", "dataUrl": "data:image/png;base64,iVBORw0KGgo=", "label": "Logo"}])
        zerochat.rag_commit_document(branch_id, "doc_extra")
        listing = self.call("knowledge_documents")
        self.assertIn("[... 1 more documents not shown", listing)
        self.assertIn("doc_extra", self.call("knowledge_documents", filter="EXTRA"))

        image = json.loads(self.call("knowledge_image", ref="doc_extra:img_1"))
        self.assertEqual((image["mime_type"], image["image_base64"], image["label"], image["markdown"]),
                         ("image/png", "iVBORw0KGgo=", "Logo", "![Logo](rag-image://doc_extra:img_1)"))

        # Formatos y tope simétricos con read_file: image/jpg se normaliza, svg/jp2 y >6 MiB se rechazan sin filtrar base64.
        exact_b64 = base64.b64encode(b"x" * zerochat.READ_FILE_IMAGE_MAX_BYTES).decode("ascii")
        over_b64 = base64.b64encode(b"x" * (zerochat.READ_FILE_IMAGE_MAX_BYTES + 1)).decode("ascii")
        zerochat.rag_begin_document(branch_id, {"id": "doc_img_limits", "title": "imgs.md"})
        zerochat.rag_append_document(branch_id, "doc_img_limits", [{"order": 0, "content": "x"}], [
            {"id": "img_jpg", "dataUrl": "data:image/jpg;base64,iVBORw0KGgo=", "label": "Jpg"},
            {"id": "img_svg", "dataUrl": "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", "label": "Svg"},
            {"id": "img_exact", "dataUrl": f"data:image/png;base64,{exact_b64}", "label": "Exact"},
            {"id": "img_over", "dataUrl": f"data:image/png;base64,{over_b64}", "label": "Over"},
        ])
        zerochat.rag_commit_document(branch_id, "doc_img_limits")
        self.assertEqual(json.loads(self.call("knowledge_image", ref="rag-image://doc_img_limits:img_jpg"))["mime_type"], "image/jpeg")
        self.assertTrue(json.loads(self.call("knowledge_image", ref="rag-image://doc_img_limits:img_exact"))["success"])
        svg_err = json.loads(self.call("knowledge_image", ref="rag-image://doc_img_limits:img_svg"))
        self.assertEqual(svg_err["success"], False)
        self.assertNotIn("image_base64", svg_err)
        over_err = json.loads(self.call("knowledge_image", ref="rag-image://doc_img_limits:img_over"))
        self.assertEqual(over_err["success"], False)
        self.assertNotIn("image_base64", over_err)


if __name__ == "__main__":
    unittest.main()
