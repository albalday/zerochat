import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from backend import use_data_dir, zerochat


def _write_skill(skills_root: Path, folder: str, content: str) -> Path:
    skill_dir = skills_root / folder
    skill_dir.mkdir(parents=True, exist_ok=True)
    skill_file = skill_dir / zerochat.SKILL_FILE_NAME
    skill_file.write_text(content, encoding="utf-8")
    return skill_file


def _empty_skills_result(project_type: str = "software") -> dict:
    return {
        "skills": [],
        "catalogs": [],
        "projectType": project_type,
        "truncated": False,
        "catalogsTruncated": False,
        "block": "",
    }


class SkillsDiscoveryTest(unittest.TestCase):
    def setUp(self):
        self.data_dir = use_data_dir(self)
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.base = Path(self._tmp.name).resolve()
        self.project_dir = self.base / "project"
        self.project_dir.mkdir()
        self.skills_dir = self.data_dir / zerochat.SKILLS_DIR_NAME
        zerochat.reset_session_authorizations()
        self.ctx = zerochat.SecurityContext(workspace_dir=self.project_dir)

    def test_carpeta_ausente_o_vacia_devuelve_catalogo_vacio(self):
        self.assertEqual(zerochat.discover_skills(self.ctx), _empty_skills_result())
        self.assertFalse(self.skills_dir.exists())
        self.skills_dir.mkdir()
        self.assertEqual(zerochat.discover_skills(self.ctx), _empty_skills_result())

    def test_hidden_skill_editor_rechecks_path_permissions_and_revision(self):
        path = _write_skill(self.skills_dir, "ops/deploy", "---\nname: deploy\ndescription: Deploy\n---\n")
        params = {"path": str(path)}
        read = "zerochat/skills/read"
        write = "zerochat/skills/write"
        def rpc(method):
            return zerochat.dispatch_files(method, params, self.ctx)

        def rules(value):
            zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": value}, context=self.ctx)

        rules([f"R:{self.skills_dir}/**"])
        self.assertFalse(zerochat.catalog_entries("ops", self.ctx)[0]["writable"])
        result, error, _ = rpc(read)
        self.assertIsNone(error)
        params.update(expected=result["sha256"], text=result["text"] + "Edited")
        self.assertIsNotNone(rpc(write)[1])
        rules([f"RW:{self.skills_dir}/**"])
        self.assertTrue(zerochat.catalog_entries("ops", self.ctx)[0]["writable"])
        self.assertIsNone(rpc(write)[1])
        self.assertEqual(rpc(write)[1]["code"], zerochat.FILE_CONFLICT_CODE)
        outside = self.base / "outside.md"
        outside.write_text("private", encoding="utf-8")
        path.unlink()
        path.symlink_to(outside)
        self.assertIsNotNone(rpc(read)[1])
        self.assertIsNotNone(rpc(write)[1])
        self.assertEqual(zerochat.catalog_entries("ops", self.ctx), [])

    def test_parsea_formatos_yaml_y_omite_invalidos_y_duplicados(self):
        _write_skill(
            self.skills_dir,
            "zeta",
            "---\nname: zeta-1\ndescription: \"Primera \\\"skill\\\" en línea\"\nextra: ignorado\n---\nCuerpo\n",
        )
        _write_skill(
            self.skills_dir,
            "alfa",
            "\ufeff---\n# comentario\nname: 'alfa'\ndescription: >-\n  Linea uno\n  linea dos\n---\n",
        )
        _write_skill(
            self.skills_dir,
            "beta",
            "---\nname: beta # comentario inline\ndescription: |\n  Bloque literal\n  con salto\n...\n",
        )
        # Duplicado de name: gana la primera carpeta en orden alfabético (alfa).
        _write_skill(self.skills_dir, "z-dup", "---\nname: alfa\ndescription: Duplicada\n---\n")
        # Inválidos y ocultos: se omiten en silencio.
        _write_skill(self.skills_dir, ".oculta", "---\nname: oculta\ndescription: No debe salir\n---\n")
        _write_skill(self.skills_dir, "sin-frontmatter", "# Sin cabecera\n")
        _write_skill(self.skills_dir, "sin-cierre", "---\nname: sin-cierre\ndescription: Incompleta\n")
        _write_skill(self.skills_dir, "nombre-mal", "---\nname: Mayus_Invalido\ndescription: Mal nombre\n---\n")
        _write_skill(self.skills_dir, "guion-doble", "---\nname: a--b\ndescription: Mal guion\n---\n")
        _write_skill(self.skills_dir, "sin-desc", "---\nname: sin-desc\ndescription:   \n---\n")

        result = zerochat.discover_skills(self.ctx)
        self.assertFalse(result["truncated"])
        self.assertEqual([item["name"] for item in result["skills"]], ["alfa", "beta", "zeta-1"])
        by_name = {item["name"]: item for item in result["skills"]}
        self.assertEqual(by_name["alfa"]["description"], "Linea uno linea dos")
        self.assertEqual(by_name["beta"]["description"], "Bloque literal con salto")
        self.assertEqual(by_name["zeta-1"]["description"], 'Primera "skill" en línea')
        self.assertEqual(by_name["alfa"]["path"], str(self.skills_dir / "alfa" / "SKILL.md"))
        block = result["block"]
        self.assertIn(f"All paths are relative to `{self.skills_dir}`", block)
        self.assertEqual(block.count(str(self.skills_dir)), 1)
        self.assertIn("\n**General**\n", block)
        self.assertIn("- alfa: Linea uno linea dos", block)
        self.assertIn("- beta: Bloque literal con salto", block)
        self.assertIn('- zeta-1 [zeta]: Primera "skill" en línea', block)
        self.assertNotIn("[Truncated at", block)

    def test_bordes_exactos_cabecera_descripcion_y_max_skills(self):
        # Borde de MAX_SKILL_HEADER_BYTES: N cabe con su cierre ---, N+1 corta el cierre fuera.
        prefix = "---\nname: borde-ok\ndescription: ok\nextra: "
        suffix = "\n---"
        pad_ok = "x" * (zerochat.MAX_SKILL_HEADER_BYTES - len(prefix) - len(suffix))
        _write_skill(self.skills_dir, "hdr-ok", prefix + pad_ok + suffix + "\n")
        prefix_bad = "---\nname: borde-largo\ndescription: ko\nextra: "
        pad_bad = "x" * (zerochat.MAX_SKILL_HEADER_BYTES - len(prefix_bad) - len(suffix) + 1)
        _write_skill(self.skills_dir, "hdr-bad", prefix_bad + pad_bad + suffix + "\n")

        # Borde de MAX_SKILL_DESCRIPTION_CHARS: N íntegra, N+1 recortada con ….
        desc_exact = "a" * zerochat.MAX_SKILL_DESCRIPTION_CHARS
        desc_over = "b" * (zerochat.MAX_SKILL_DESCRIPTION_CHARS + 1)
        _write_skill(self.skills_dir, "desc-exact", f"---\nname: desc-exact\ndescription: {desc_exact}\n---\n")
        _write_skill(self.skills_dir, "desc-over", f"---\nname: desc-over\ndescription: {desc_over}\n---\n")

        # Borde de MAX_SKILL_BLOCK_DESCRIPTION_CHARS en block (N íntegra, N+1 recortada con …), manteniendo hasta MAX_SKILL_DESCRIPTION_CHARS en metadata.
        block_exact = "c" * zerochat.MAX_SKILL_BLOCK_DESCRIPTION_CHARS
        block_over = "d" * (zerochat.MAX_SKILL_BLOCK_DESCRIPTION_CHARS + 1)
        _write_skill(self.skills_dir, "blk-exact", f"---\nname: blk-exact\ndescription: {block_exact}\n---\n")
        _write_skill(self.skills_dir, "blk-over", f"---\nname: blk-over\ndescription: {block_over}\n---\n")

        res = zerochat.discover_skills(self.ctx)
        by_name = {item["name"]: item for item in res["skills"]}
        self.assertIn("borde-ok", by_name)
        self.assertNotIn("borde-largo", by_name)
        self.assertEqual(by_name["desc-exact"]["description"], desc_exact)
        self.assertEqual(len(by_name["desc-over"]["description"]), zerochat.MAX_SKILL_DESCRIPTION_CHARS)
        self.assertTrue(by_name["desc-over"]["description"].endswith("…"))
        self.assertEqual(by_name["blk-over"]["description"], block_over)
        self.assertEqual(by_name["blk-over"]["blockDescription"], f"{'d' * (zerochat.MAX_SKILL_BLOCK_DESCRIPTION_CHARS - 1)}…")
        self.assertEqual(by_name["blk-exact"]["blockDescription"], block_exact)
        self.assertIn(f"- blk-exact: {block_exact}", res["block"])
        self.assertIn(f"- blk-over: {'d' * (zerochat.MAX_SKILL_BLOCK_DESCRIPTION_CHARS - 1)}…", res["block"])

        # Borde exacto MAX_SKILLS_BLOCK_CHARS para degradar catálogos enteros a solo nombres (N cabe en active, N+1 degrada beta entero).
        shutil.rmtree(self.skills_dir)
        self.skills_dir.mkdir()
        _write_skill(self.skills_dir, "g0", "---\nname: g0\ndescription: Skill general fija\n---\n")
        for idx in range(25):
            _write_skill(self.skills_dir / "alfa", f"a-{idx:02d}", f"---\nname: a-{idx:02d}\ndescription: {'a' * 120}\n---\n")
        for idx in range(33):
            _write_skill(self.skills_dir / "beta", f"b-{idx:02d}", f"---\nname: b-{idx:02d}\ndescription: {'b' * 120}\n---\n")
        probe = zerochat.discover_skills(self.ctx)
        self.assertEqual({c["id"]: c["effectiveMode"] for c in probe["catalogs"]},
                         {"general": "active", "alfa": "active", "beta": "active"})
        # Rellena beta hasta que el bloque en active mida exactamente MAX_SKILLS_BLOCK_CHARS (N).
        gap = zerochat.MAX_SKILLS_BLOCK_CHARS - len(probe["block"])
        # Línea "\n- b-33: <desc>" aporta 9 + len(desc) caracteres.
        exact_desc = "b" * (gap - 9)
        self.assertLessEqual(len(exact_desc), zerochat.MAX_SKILL_BLOCK_DESCRIPTION_CHARS)
        _write_skill(self.skills_dir / "beta", "b-33", f"---\nname: b-33\ndescription: {exact_desc}\n---\n")
        at_demote_limit = zerochat.discover_skills(self.ctx)
        self.assertEqual(len(at_demote_limit["block"]), zerochat.MAX_SKILLS_BLOCK_CHARS)
        self.assertFalse(at_demote_limit["truncated"])
        self.assertEqual({c["id"]: c["effectiveMode"] for c in at_demote_limit["catalogs"]},
                         {"general": "active", "alfa": "active", "beta": "active"})

        # N+1: un carácter más en beta degrada todo el catálogo beta a names-only sin truncar ninguna skill.
        _write_skill(self.skills_dir / "beta", "b-33", f"---\nname: b-33\ndescription: {exact_desc}x\n---\n")
        over_demote_limit = zerochat.discover_skills(self.ctx)
        self.assertLessEqual(len(over_demote_limit["block"]), zerochat.MAX_SKILLS_BLOCK_CHARS)
        self.assertFalse(over_demote_limit["truncated"])
        self.assertEqual(len(over_demote_limit["skills"]), 60)
        self.assertEqual({c["id"]: c["effectiveMode"] for c in over_demote_limit["catalogs"]},
                         {"general": "active", "alfa": "active", "beta": "names"})
        self.assertIn("**beta**\n`b-00`, `b-01`", over_demote_limit["block"])
        self.assertNotIn("[Truncated at", over_demote_limit["block"])

        # Borde exacto MAX_SKILLS_BLOCK_CHARS para corte cuando todo está en names-only (N sin truncar, N+1 trunca con aviso).
        shutil.rmtree(self.skills_dir)
        self.skills_dir.mkdir()
        # Los primeros cuatro catálogos caben. El quinto lleva el bloque al límite.
        skills_per_catalog = 90
        for cat_idx in range(5):
            for idx in range(skills_per_catalog):
                name = f"sk{cat_idx}-{idx:03d}-abcdef"
                _write_skill(self.skills_dir / f"c{cat_idx}", name, f"---\nname: {name}\ndescription: Desc\n---\n")
        zerochat.save_project_environment(self.ctx.key, {"skillCatalogLevels": {f"c{i}": "names" for i in range(5)}})
        self.assertTrue(zerochat.discover_skills(self.ctx)["truncated"])
        for idx in range(skills_per_catalog - 1, -1, -1):
            shutil.rmtree(self.skills_dir / "c4" / f"sk4-{idx:03d}-abcdef")
            cur = zerochat.discover_skills(self.ctx)
            if not cur["truncated"]:
                if zerochat.MAX_SKILLS_BLOCK_CHARS - len(cur["block"]) < 5 and idx > 0:
                    shutil.rmtree(self.skills_dir / "c4" / f"sk4-{idx - 1:03d}-abcdef")
                    cur = zerochat.discover_skills(self.ctx)
                break
        gap = zerochat.MAX_SKILLS_BLOCK_CHARS - len(cur["block"])
        # La coma, el espacio y los dos acentos graves aportan cuatro caracteres.
        self.assertGreaterEqual(gap, 5)
        self.assertLessEqual(gap - 4, zerochat.MAX_SKILL_NAME_CHARS)
        exact_name = "x" * (gap - 4)
        _write_skill(self.skills_dir / "c4", exact_name, f"---\nname: {exact_name}\ndescription: Exact\n---\n")
        at_cut_limit = zerochat.discover_skills(self.ctx)
        self.assertEqual(len(at_cut_limit["block"]), zerochat.MAX_SKILLS_BLOCK_CHARS)
        self.assertFalse(at_cut_limit["truncated"])
        self.assertNotIn("[Truncated at", at_cut_limit["block"])

        _write_skill(self.skills_dir / "c4", "zzzz-extra", "---\nname: zzzz-extra\ndescription: Extra\n---\n")
        over_cut_limit = zerochat.discover_skills(self.ctx)
        self.assertTrue(over_cut_limit["truncated"])
        self.assertLessEqual(len(over_cut_limit["block"]), zerochat.MAX_SKILLS_BLOCK_CHARS)
        self.assertIn(f"[Truncated at {zerochat.MAX_SKILLS_BLOCK_CHARS} chars:", over_cut_limit["block"])
        self.assertNotIn("zzzz-extra", [s["name"] for s in over_cut_limit["skills"]])
        self.assertNotIn("zzzz-extra", over_cut_limit["block"])

    def test_filtrado_por_directory_rules_y_symlinks(self):
        _write_skill(self.skills_dir, "alfa", "---\nname: alfa\ndescription: Skill alfa\n---\n")
        _write_skill(self.skills_dir, "beta", "---\nname: beta\ndescription: Skill beta\n---\n")
        outside = self.base / "outside-skill"
        outside.mkdir()
        (outside / "SKILL.md").write_text("---\nname: externa\ndescription: Fuera de skills\n---\n", encoding="utf-8")
        try:
            os.symlink(outside, self.skills_dir / "externa")
            has_symlink = True
        except OSError:
            has_symlink = False

        # Por defecto: alfa y beta son visibles; el symlink fuera de ~/zerochat/skills no tiene R:.
        names_default = [item["name"] for item in zerochat.discover_skills(self.ctx)["skills"]]
        self.assertEqual(names_default, ["alfa", "beta"])

        # Lista vacía []: no se anuncia ninguna skill.
        zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": []}, context=self.ctx)
        self.assertEqual(zerochat.discover_skills(self.ctx)["skills"], [])

        # Restringido a una sola skill concreta.
        alfa_rule = f"R:{zerochat.normalize_directory_path(str(self.skills_dir / 'alfa'))}/**"
        zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": ["RWX:./**", alfa_rule]}, context=self.ctx)
        self.assertEqual([item["name"] for item in zerochat.discover_skills(self.ctx)["skills"]], ["alfa"])

        # Al conceder R: sobre el destino del symlink, pasa a anunciarse.
        if has_symlink:
            out_rule = f"R:{zerochat.normalize_directory_path(str(outside))}/**"
            zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": ["RWX:./**", out_rule]}, context=self.ctx)
            self.assertEqual([item["name"] for item in zerochat.discover_skills(self.ctx)["skills"]], ["externa"])

    def test_ignora_allow_de_read_file_y_mantiene_motor_completo_en_read_file(self):
        _write_skill(self.skills_dir, "alfa", "---\nname: alfa\ndescription: Skill alfa\n---\n")
        _write_skill(self.skills_dir / "cat", "en-cat", "---\nname: en-cat\ndescription: En catalogo\n---\n")
        outside = self.base / "outside-skill"
        outside.mkdir()
        outside_file = outside / "SKILL.md"
        outside_file.write_text("---\nname: externa\ndescription: Fuera de skills\n---\n", encoding="utf-8")
        try:
            os.symlink(outside, self.skills_dir / "externa")
            file_link_dir = self.skills_dir / "cat" / "archivo-enlace"
            file_link_dir.mkdir(parents=True)
            os.symlink(outside_file, file_link_dir / "SKILL.md")
            has_symlink = True
        except OSError:
            has_symlink = False

        # Regla allow permanente de herramienta sobre read_file no abre la visibilidad sin directoryRules.
        zerochat.ACCESS_CONTROLLER.import_state(
            {"directoryRules": [], "tools": {"read_file": {"policy": zerochat.POLICY_ALLOW}}},
            context=self.ctx,
        )
        self.assertEqual(zerochat.discover_skills(self.ctx)["skills"], [])
        # read_file conserva el motor completo y sí queda autorizado por su regla de herramienta.
        self.assertTrue(
            zerochat.ACCESS_CONTROLLER.evaluate_authorization(
                "read_file", {"path": str(self.skills_dir / "alfa" / "SKILL.md")}, context=self.ctx
            ).allowed
        )

        # Con reglas por defecto y allow en sesión sobre read_file, los enlaces fuera de skills siguen ocultos.
        zerochat.ACCESS_CONTROLLER.import_state({"tools": {"read_file": None}}, context=self.ctx)
        zerochat.ACCESS_CONTROLLER.apply_session_overlay(
            {"directoryRules": zerochat.ACCESS_CONTROLLER.get_default_directory_rules(self.ctx),
             "tools": {"read_file": {"policy": zerochat.POLICY_ALLOW}}},
            self.ctx,
        )
        visible_names = [item["name"] for item in zerochat.discover_skills(self.ctx)["skills"]]
        self.assertEqual(visible_names, ["alfa", "en-cat"])
        if has_symlink:
            self.assertNotIn("externa", visible_names)
            self.assertTrue(
                zerochat.ACCESS_CONTROLLER.evaluate_authorization(
                    "read_file", {"path": str(self.skills_dir / "externa" / "SKILL.md")}, context=self.ctx
                ).allowed
            )
            self.assertTrue(
                zerochat.ACCESS_CONTROLLER.evaluate_authorization(
                    "read_file", {"path": str(self.skills_dir / "cat" / "archivo-enlace" / "SKILL.md")}, context=self.ctx
                ).allowed
            )

        # Reglas explícitas ask y deny sobre read_file siguen ocultando las skills.
        zerochat.reset_session_authorizations()
        for policy in (zerochat.POLICY_ASK, zerochat.POLICY_DENY):
            zerochat.ACCESS_CONTROLLER.import_state(
                {"directoryRules": zerochat.ACCESS_CONTROLLER.get_default_directory_rules(self.ctx),
                 "tools": {"read_file": {"policy": policy}}},
                context=self.ctx,
            )
            self.assertEqual(zerochat.discover_skills(self.ctx)["skills"], [], policy)

        # allowAll del proyecto sí habilita la visibilidad (sin deny/ask explícito en read_file).
        zerochat.ACCESS_CONTROLLER.import_state(
            {"allowAll": True, "directoryRules": [], "tools": {"read_file": None}},
            context=self.ctx,
        )
        expected = ["alfa", "en-cat", "externa"] if has_symlink else ["alfa", "en-cat"]
        self.assertEqual([item["name"] for item in zerochat.discover_skills(self.ctx)["skills"]], expected)

    def test_rpc_initialize_set_directory_list_y_runner_grant(self):
        _write_skill(self.skills_dir, "whatsapp", "---\nname: whatsapp\ndescription: Mensajes de WhatsApp\n---\n")
        other_project = self.base / "other"
        other_project.mkdir()
        zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": []}, context=zerochat.SecurityContext(workspace_dir=other_project))

        init_result, init_err, _ = zerochat.dispatch_local("initialize", {}, self.ctx)
        self.assertIsNone(init_err)
        init_skills = init_result["skills"]
        self.assertEqual([s["name"] for s in init_skills["skills"]], ["whatsapp"])

        list_result, list_err, _ = zerochat.dispatch_local("zerochat/skills/list", {}, self.ctx)
        self.assertIsNone(list_err)
        self.assertEqual(list_result, init_skills)

        # Al cambiar a other_project (con directoryRules: []), set_directory devuelve skills vacías.
        switch_result, switch_err, _ = zerochat.dispatch_local("zerochat/project/set_directory", {"path": str(other_project)}, self.ctx)
        self.assertIsNone(switch_err)
        self.assertEqual(switch_result["skills"], _empty_skills_result())

        # La credencial del runner puede invocar zerochat/skills/list.
        runner_grant = zerochat.TokenGrant(
            token="tok", kind="runner", date="2026-12-13", created_at=0.0,
            run_id="run-1", conversation_id="conv-1", project=self.ctx.key,
        )
        self.assertTrue(runner_grant.allows("zerochat/skills/list", {}))

    def test_descubre_catalogos_un_nivel_y_agrupa_sueltas_en_general(self):
        # Skills sueltas en la raíz y dentro de general/ comparten el catálogo general.
        _write_skill(self.skills_dir, "whatsapp", "---\nname: whatsapp\ndescription: Mensajes de WhatsApp\n---\n")
        _write_skill(self.skills_dir / "general", "ntfy", "---\nname: ntfy\ndescription: Avisos push\n---\n")
        # Catálogos de un nivel (<catalog>/<skill>/SKILL.md).
        _write_skill(self.skills_dir / "software", "lint", "---\nname: lint\ndescription: Revisión de código\n---\n")
        _write_skill(self.skills_dir / "hermes", "deploy", "---\nname: deploy\ndescription: Despliegue\n---\n")
        # Nivel más profundo (<catalog>/<subcat>/<skill>/SKILL.md) y carpetas ocultas: ignorados.
        _write_skill(self.skills_dir / "hermes" / "nested", "deep", "---\nname: deep\ndescription: No descubrir\n---\n")
        _write_skill(self.skills_dir / "hermes", ".oculta", "---\nname: oculta-sub\ndescription: No descubrir\n---\n")
        _write_skill(self.skills_dir / ".oculto", "dentro", "---\nname: oculta-cat\ndescription: No descubrir\n---\n")

        result = zerochat.discover_skills(self.ctx)
        self.assertFalse(result["catalogsTruncated"])
        by_name = {item["name"]: item for item in result["skills"]}
        self.assertEqual(set(by_name), {"deploy", "lint", "ntfy", "whatsapp"})
        self.assertEqual(by_name["whatsapp"]["catalog"], "general")
        self.assertEqual(by_name["ntfy"]["catalog"], "general")
        self.assertEqual(by_name["lint"]["catalog"], "software")
        self.assertEqual(by_name["deploy"]["catalog"], "hermes")

        self.assertEqual([cat["id"] for cat in result["catalogs"]], ["general", "hermes", "software"])
        by_cat = {cat["id"]: cat for cat in result["catalogs"]}
        self.assertEqual(by_cat["general"]["displayName"], "General")
        self.assertEqual(by_cat["general"]["skillCount"], 2)
        self.assertEqual(by_cat["hermes"]["displayName"], "hermes")
        self.assertEqual(by_cat["hermes"]["skillCount"], 1)
        self.assertEqual(by_cat["software"]["skillCount"], 1)
        # general agrupa sueltas (<name>) y subcarpeta general/ ([general/<name>]), exponiendo label en skills.
        self.assertEqual(by_name["whatsapp"]["label"], "whatsapp")
        self.assertEqual(by_name["ntfy"]["label"], "ntfy [general/ntfy]")
        self.assertIn("- whatsapp: Mensajes de WhatsApp", result["block"])
        self.assertIn("- ntfy [general/ntfy]: Avisos push", result["block"])

    def test_niveles_por_proyecto_y_defaults_segun_orientacion_y_tipo_proyecto(self):
        # Suelta sin catalog.json (general, orientation=None) + tres catálogos con orientación declarada.
        _write_skill(self.skills_dir, "personal", "---\nname: personal\ndescription: Skill personal\n---\n")
        for cid, orientation, skill_name in (
            ("cat-gen", "general", "s-gen"),
            ("cat-sw", "software", "s-sw"),
            ("cat-ag", "agent", "s-ag"),
        ):
            _write_skill(self.skills_dir / cid, skill_name, f"---\nname: {skill_name}\ndescription: Desc {cid}\n---\n")
            (self.skills_dir / cid / zerochat.CATALOG_META_FILE_NAME).write_text(
                json.dumps({"orientation": orientation}), encoding="utf-8"
            )
        # Colisión de nombre entre cat-ag (oculto en software) y cat-sw (activo en software): el oculto no tapa al activo.
        _write_skill(self.skills_dir / "cat-ag", "compartida", "---\nname: compartida\ndescription: Oculta\n---\n")
        _write_skill(self.skills_dir / "cat-sw", "compartida", "---\nname: compartida\ndescription: Visible\n---\n")

        # 1. Proyecto software (sin agents/): general=active, cat-gen=names, cat-sw=active, cat-ag=hidden.
        sw_res = zerochat.discover_skills(self.ctx)
        self.assertEqual(sw_res["projectType"], "software")
        sw_cats = {c["id"]: c for c in sw_res["catalogs"]}
        self.assertEqual({k: v["defaultLevel"] for k, v in sw_cats.items()},
                         {"general": "active", "cat-gen": "names", "cat-sw": "active", "cat-ag": "hidden"})
        self.assertEqual({k: v["effectiveMode"] for k, v in sw_cats.items()},
                         {"general": "active", "cat-gen": "names", "cat-sw": "active", "cat-ag": "hidden"})
        self.assertEqual(sw_cats["cat-ag"]["skillCount"], 2)
        self.assertNotIn("s-ag", [s["name"] for s in sw_res["skills"]])
        self.assertNotIn("cat-ag", sw_res["block"])
        self.assertIn("**cat-gen**\n`s-gen`", sw_res["block"])
        self.assertIn("- s-sw: Desc cat-sw", sw_res["block"])
        self.assertIn("- compartida: Visible", sw_res["block"])

        # 2. Proyecto general (~/zerochat/general): general=active, cat-gen=active, cat-sw=names, cat-ag=names.
        gen_ctx = zerochat.SecurityContext(workspace_dir=zerochat.get_no_project_dir().resolve())
        gen_res = zerochat.discover_skills(gen_ctx)
        self.assertEqual(gen_res["projectType"], "general")
        self.assertEqual({c["id"]: c["defaultLevel"] for c in gen_res["catalogs"]},
                         {"general": "active", "cat-gen": "active", "cat-sw": "names", "cat-ag": "names"})

        # 3. Proyecto de agentes (con carpeta agents/): general=active, cat-gen=names, cat-sw=names, cat-ag=active.
        agent_proj = self.base / "agent-proj"
        (agent_proj / "agents").mkdir(parents=True)
        ag_ctx = zerochat.SecurityContext(workspace_dir=agent_proj)
        ag_res = zerochat.discover_skills(ag_ctx)
        self.assertEqual(ag_res["projectType"], "agent")
        self.assertEqual({c["id"]: c["defaultLevel"] for c in ag_res["catalogs"]},
                         {"general": "active", "cat-gen": "names", "cat-sw": "names", "cat-ag": "active"})
        self.assertIn("- s-ag: Desc cat-ag", ag_res["block"])

        # 4. Niveles guardados en project_environments por proyecto (set_project_environment devuelve skills actualizadas).
        set_res, err, _ = zerochat.dispatch_local(
            "zerochat/project/environment/set",
            {"skillCatalogLevels": {"cat-ag": "active", "cat-sw": "hidden", "general": "names"}},
            self.ctx,
        )
        self.assertIsNone(err)
        updated = set_res["skills"]
        upd_cats = {c["id"]: c for c in updated["catalogs"]}
        self.assertEqual({k: v["level"] for k, v in upd_cats.items()},
                         {"general": "names", "cat-gen": "names", "cat-sw": "hidden", "cat-ag": "active"})
        self.assertIn("- s-ag: Desc cat-ag", updated["block"])
        self.assertIn("**General**\n`personal`", updated["block"])
        self.assertNotIn("cat-sw", updated["block"])
        self.assertNotIn("s-sw", [s["name"] for s in updated["skills"]])
        # Otro proyecto conserva sus defaults propios sin verse afectado.
        self.assertEqual({c["id"]: c["level"] for c in zerochat.discover_skills(ag_ctx)["catalogs"]},
                         {"general": "active", "cat-gen": "names", "cat-sw": "names", "cat-ag": "active"})

    def test_metadata_opcional_catalogo_y_bordes_n_n1(self):
        # Metadata válida con descripción multilínea normalizada a una línea, orientation y source.
        _write_skill(self.skills_dir / "hermes", "deploy", "---\nname: deploy\ndescription: Despliegue\n---\n")
        (self.skills_dir / "hermes" / zerochat.CATALOG_META_FILE_NAME).write_text(
            json.dumps({
                "displayName": "  Hermes   Skills  ",
                "description": "Linea uno\n  linea   dos",
                "orientation": "AGENT",
                "source": {"type": "git", "url": "https://example.com/repo.git", "ref": "main", "ignored": 123},
            }),
            encoding="utf-8",
        )
        # Metadata con valores inválidos/corruptos no impide descubrir el catálogo.
        _write_skill(self.skills_dir / "roto", "s1", "---\nname: s1\ndescription: Skill uno\n---\n")
        (self.skills_dir / "roto" / zerochat.CATALOG_META_FILE_NAME).write_text("{json invalido", encoding="utf-8")

        _write_skill(self.skills_dir / "bad-fields", "s2", "---\nname: s2\ndescription: Skill dos\n---\n")
        (self.skills_dir / "bad-fields" / zerochat.CATALOG_META_FILE_NAME).write_text(
            json.dumps({"displayName": "   ", "orientation": "desconocida", "source": {"url": "sin-tipo"}}),
            encoding="utf-8",
        )

        # Borde exacto MAX_CATALOG_NAME_CHARS y MAX_CATALOG_DESCRIPTION_CHARS (N íntegro, N+1 truncado con …).
        name_ok = "n" * zerochat.MAX_CATALOG_NAME_CHARS
        name_over = "n" * (zerochat.MAX_CATALOG_NAME_CHARS + 1)
        desc_ok = "d" * zerochat.MAX_CATALOG_DESCRIPTION_CHARS
        desc_over = "d" * (zerochat.MAX_CATALOG_DESCRIPTION_CHARS + 1)
        _write_skill(self.skills_dir / "edge-ok", "s3", "---\nname: s3\ndescription: Ok\n---\n")
        (self.skills_dir / "edge-ok" / zerochat.CATALOG_META_FILE_NAME).write_text(
            json.dumps({"displayName": name_ok, "description": desc_ok}),
            encoding="utf-8",
        )
        _write_skill(self.skills_dir / "edge-over", "s4", "---\nname: s4\ndescription: Over\n---\n")
        (self.skills_dir / "edge-over" / zerochat.CATALOG_META_FILE_NAME).write_text(
            json.dumps({"displayName": name_over, "description": desc_over}),
            encoding="utf-8",
        )

        # Borde exacto MAX_CATALOG_META_BYTES (N bytes se lee, N+1 se ignora).
        _write_skill(self.skills_dir / "bytes-ok", "s5", "---\nname: s5\ndescription: Ok\n---\n")
        prefix = '{"displayName":"Exacto","pad":"'
        suffix = '"}'
        pad_ok = "x" * (zerochat.MAX_CATALOG_META_BYTES - len(prefix) - len(suffix))
        (self.skills_dir / "bytes-ok" / zerochat.CATALOG_META_FILE_NAME).write_text(
            prefix + pad_ok + suffix, encoding="utf-8"
        )
        _write_skill(self.skills_dir / "bytes-over", "s6", "---\nname: s6\ndescription: Over\n---\n")
        pad_over = "x" * (zerochat.MAX_CATALOG_META_BYTES - len(prefix) - len(suffix) + 1)
        (self.skills_dir / "bytes-over" / zerochat.CATALOG_META_FILE_NAME).write_text(
            prefix + pad_over + suffix, encoding="utf-8"
        )

        res = zerochat.discover_skills(self.ctx)
        by_cat = {cat["id"]: cat for cat in res["catalogs"]}
        self.assertEqual(by_cat["hermes"]["displayName"], "Hermes Skills")
        self.assertEqual(by_cat["hermes"]["description"], "Linea uno linea dos")
        self.assertEqual(by_cat["hermes"]["orientation"], "agent")
        self.assertEqual(by_cat["hermes"]["source"], {"type": "git", "url": "https://example.com/repo.git", "ref": "main"})

        self.assertEqual(by_cat["roto"]["displayName"], "roto")
        self.assertIsNone(by_cat["roto"]["orientation"])
        self.assertEqual(by_cat["bad-fields"]["displayName"], "bad-fields")
        self.assertIsNone(by_cat["bad-fields"]["orientation"])
        self.assertIsNone(by_cat["bad-fields"]["source"])

        self.assertEqual(by_cat["edge-ok"]["displayName"], name_ok)
        self.assertEqual(by_cat["edge-ok"]["description"], desc_ok)
        self.assertEqual(len(by_cat["edge-over"]["displayName"]), zerochat.MAX_CATALOG_NAME_CHARS)
        self.assertTrue(by_cat["edge-over"]["displayName"].endswith("…"))
        self.assertEqual(len(by_cat["edge-over"]["description"]), zerochat.MAX_CATALOG_DESCRIPTION_CHARS)
        self.assertTrue(by_cat["edge-over"]["description"].endswith("…"))

        self.assertEqual(by_cat["bytes-ok"]["displayName"], "Exacto")
        self.assertEqual(by_cat["bytes-over"]["displayName"], "bytes-over")

    @unittest.skipIf(os.name == "nt", "Windows normaliza los espacios finales")
    def test_ocultar_catalogo_con_espacio_no_cambia_otro(self):
        for catalog, name in (("ops", "first"), ("ops ", "second")):
            _write_skill(self.skills_dir, f"{catalog}/{name}", f"---\nname: {name}\ndescription: Skill\n---\n")
        zerochat.save_project_environment(self.ctx.key, {"skillCatalogLevels": {"ops ": "hidden"}})
        data = zerochat.discover_skills(self.ctx)
        self.assertEqual({cat["id"]: cat["level"] for cat in data["catalogs"]}, {"ops": "active", "ops ": "hidden"})
        self.assertEqual([skill["name"] for skill in data["skills"]], ["first"])

    def test_metadatos_no_decodificables_no_interrumpen_guardado(self):
        for name in ("ops", "other"):
            _write_skill(self.skills_dir, f"{name}/{name}", f"---\nname: {name}\ndescription: Skill\n---\n")
        meta = self.skills_dir / "ops" / zerochat.CATALOG_META_FILE_NAME
        meta.write_text('{"extra":' + "1" * 5000 + "}", encoding="utf-8")
        levels = {"other": "names"}
        result, error, _ = zerochat.dispatch_local(
            "zerochat/project/environment/set", {"skillCatalogLevels": levels}, self.ctx)
        self.assertIsNone(error)
        self.assertEqual(result["projectEnvironment"]["skillCatalogLevels"], levels)
        self.assertEqual([item["name"] for item in result["skills"]["skills"]], ["ops", "other"])

    def test_escaneo_acotado_antes_de_filtrar_y_consulta_aislada(self):
        limit = zerochat.MAX_SKILL_SCAN_ENTRIES
        catalog = self.skills_dir / "ops"
        for index in range(limit):
            _write_skill(catalog, str(index), "---\nname: dup\ndescription: Duplicada\n---\n")
        _write_skill(self.skills_dir, "other/extra", "---\nname: extra\ndescription: Otra\n---\n")
        exact = zerochat.discover_skills(self.ctx)
        self.assertFalse(exact["catalogsTruncated"])
        self.assertFalse(exact["catalogs"][0]["truncated"])
        (catalog / "empty").mkdir()
        with mock.patch.object(zerochat, "_read_skill_entry", wraps=zerochat._read_skill_entry) as read:
            over = zerochat.discover_skills(self.ctx)
        self.assertLessEqual(read.call_count, limit + 1)  # Incluye la skill de other.
        self.assertTrue(over["catalogsTruncated"])
        self.assertTrue(over["catalogs"][0]["truncated"])
        with mock.patch.object(os, "scandir", wraps=os.scandir) as scan:
            entries = zerochat.catalog_entries("other", self.ctx)
        self.assertEqual([item["name"] for item in entries], ["extra"])
        self.assertNotIn(mock.call(catalog), scan.call_args_list)

        shutil.rmtree(self.skills_dir)
        self.skills_dir.mkdir()
        for index in range(limit):
            (self.skills_dir / str(index)).touch()
        self.assertFalse(zerochat.discover_skills(self.ctx)["catalogsTruncated"])
        (self.skills_dir / "extra").touch()
        self.assertTrue(zerochat.discover_skills(self.ctx)["catalogsTruncated"])

    def test_topes_escaneo_catalogos_y_skills_por_catalogo(self):
        # Borde MAX_SKILLS_PER_CATALOG en un catálogo con carpeta propia (N sin truncar, N+1 trunca).
        cat_dir = self.skills_dir / "grande"
        for idx in range(zerochat.MAX_SKILLS_PER_CATALOG):
            _write_skill(cat_dir, f"k-{idx:03d}", f"---\nname: k-{idx:03d}\ndescription: Skill {idx}\n---\n")
        at_cat_limit = zerochat.discover_skills(self.ctx)
        self.assertEqual(at_cat_limit["catalogs"][0]["skillCount"], zerochat.MAX_SKILLS_PER_CATALOG)
        self.assertFalse(at_cat_limit["catalogs"][0]["truncated"])

        _write_skill(cat_dir, "k-999", "---\nname: k-999\ndescription: Extra\n---\n")
        over_cat_limit = zerochat.discover_skills(self.ctx)
        self.assertEqual(over_cat_limit["catalogs"][0]["skillCount"], zerochat.MAX_SKILLS_PER_CATALOG)
        self.assertTrue(over_cat_limit["catalogs"][0]["truncated"])

        # Borde MAX_SKILLS_PER_CATALOG para skills sueltas (general).
        shutil.rmtree(cat_dir)
        for idx in range(zerochat.MAX_SKILLS_PER_CATALOG):
            _write_skill(self.skills_dir, f"g-{idx:03d}", f"---\nname: g-{idx:03d}\ndescription: General {idx}\n---\n")
        at_general_limit = zerochat.discover_skills(self.ctx)
        self.assertEqual(at_general_limit["catalogs"][0]["id"], "general")
        self.assertEqual(at_general_limit["catalogs"][0]["skillCount"], zerochat.MAX_SKILLS_PER_CATALOG)
        self.assertFalse(at_general_limit["catalogs"][0]["truncated"])

        _write_skill(self.skills_dir, "g-999", "---\nname: g-999\ndescription: Extra\n---\n")
        over_general_limit = zerochat.discover_skills(self.ctx)
        self.assertEqual(over_general_limit["catalogs"][0]["skillCount"], zerochat.MAX_SKILLS_PER_CATALOG)
        self.assertTrue(over_general_limit["catalogs"][0]["truncated"])

        # Borde MAX_SKILL_CATALOGS (N sin truncar, N+1 marca catalogsTruncated).
        shutil.rmtree(self.skills_dir)
        self.skills_dir.mkdir()
        # Carpetas vacías o sin SKILL.md no consumen cupo de MAX_SKILL_CATALOGS.
        for idx in range(5):
            (self.skills_dir / f"00-vacia-{idx}").mkdir()
        for idx in range(zerochat.MAX_SKILL_CATALOGS):
            _write_skill(
                self.skills_dir / f"cat-{idx:03d}",
                f"s-{idx:03d}",
                f"---\nname: s-{idx:03d}\ndescription: Cat {idx}\n---\n",
            )
        at_catalogs_limit = zerochat.discover_skills(self.ctx)
        self.assertEqual(len(at_catalogs_limit["catalogs"]), zerochat.MAX_SKILL_CATALOGS)
        self.assertFalse(at_catalogs_limit["catalogsTruncated"])

        _write_skill(
            self.skills_dir / "cat-999",
            "s-999",
            "---\nname: s-999\ndescription: Extra cat\n---\n",
        )
        over_catalogs_limit = zerochat.discover_skills(self.ctx)
        self.assertEqual(len(over_catalogs_limit["catalogs"]), zerochat.MAX_SKILL_CATALOGS)
        self.assertTrue(over_catalogs_limit["catalogsTruncated"])
        self.assertNotIn("cat-999", [c["id"] for c in over_catalogs_limit["catalogs"]])

    def test_una_sola_lectura_de_politicas_catalog_json_con_symlink_y_prioridad_de_general(self):
        # F-05: general prevalece sobre un catálogo alfabéticamente anterior (aaa) y skillCount de aaa no varía.
        _write_skill(self.skills_dir, "propia", "---\nname: compartida\ndescription: De general\n---\n")
        _write_skill(self.skills_dir / "aaa", "dup", "---\nname: compartida\ndescription: De aaa\n---\n")
        _write_skill(self.skills_dir / "aaa", "propia-aaa", "---\nname: propia-aaa\ndescription: Solo en aaa\n---\n")

        # F-02: catalog.json enlazado fuera de ~/zerochat/skills se ignora si directoryRules no concede R:.
        outside_meta = self.base / "secret_catalog.json"
        outside_meta.write_text(json.dumps({"displayName": "Filtrado", "description": "Secreto"}), encoding="utf-8")
        try:
            os.symlink(outside_meta, self.skills_dir / "aaa" / zerochat.CATALOG_META_FILE_NAME)
            has_symlink = True
        except OSError:
            has_symlink = False

        # F-01: discover_skills lee _effective_state exactamente una vez aunque haya múltiples skills y catalog.json.
        with mock.patch.object(
            zerochat.ACCESS_CONTROLLER, "_effective_state", wraps=zerochat.ACCESS_CONTROLLER._effective_state
        ) as spy_effective:
            res = zerochat.discover_skills(self.ctx)
        self.assertEqual(spy_effective.call_count, 1)

        by_name = {s["name"]: s for s in res["skills"]}
        self.assertEqual(by_name["compartida"]["catalog"], "general")
        self.assertEqual(by_name["compartida"]["description"], "De general")
        by_cat = {c["id"]: c for c in res["catalogs"]}
        self.assertEqual(by_cat["general"]["skillCount"], 1)
        self.assertEqual(by_cat["aaa"]["skillCount"], 2)
        if has_symlink:
            self.assertEqual(by_cat["aaa"]["displayName"], "aaa")
            self.assertEqual(by_cat["aaa"]["description"], "")


if __name__ == "__main__":
    unittest.main()
