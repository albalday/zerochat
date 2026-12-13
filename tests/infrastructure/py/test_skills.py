import os
import tempfile
import unittest
from pathlib import Path

from backend import use_data_dir, zerochat


def _write_skill(skills_root: Path, folder: str, content: str) -> Path:
    skill_dir = skills_root / folder
    skill_dir.mkdir(parents=True, exist_ok=True)
    skill_file = skill_dir / zerochat.SKILL_FILE_NAME
    skill_file.write_text(content, encoding="utf-8")
    return skill_file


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
        self.assertEqual(zerochat.discover_skills(self.ctx), {"skills": [], "truncated": False, "block": ""})
        self.assertFalse(self.skills_dir.exists())
        self.skills_dir.mkdir()
        self.assertEqual(zerochat.discover_skills(self.ctx), {"skills": [], "truncated": False, "block": ""})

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
        self.assertTrue(result["block"].startswith("*Available skills:* When a task matches one of these skills, read its SKILL.md with read_file before proceeding:\n"))
        self.assertIn(f"- alfa ({by_name['alfa']['path']}): Linea uno linea dos", result["block"])
        self.assertNotIn("Only the first", result["block"])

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

        res = zerochat.discover_skills(self.ctx)
        by_name = {item["name"]: item for item in res["skills"]}
        self.assertIn("borde-ok", by_name)
        self.assertNotIn("borde-largo", by_name)
        self.assertEqual(by_name["desc-exact"]["description"], desc_exact)
        self.assertEqual(len(by_name["desc-over"]["description"]), zerochat.MAX_SKILL_DESCRIPTION_CHARS)
        self.assertTrue(by_name["desc-over"]["description"].endswith("…"))

        # Borde de MAX_SKILLS: N no trunca, N+1 trunca.
        for child in list(self.skills_dir.iterdir()):
            for f in child.iterdir():
                f.unlink()
            child.rmdir()
        for idx in range(zerochat.MAX_SKILLS):
            _write_skill(self.skills_dir, f"s-{idx:03d}", f"---\nname: s-{idx:03d}\ndescription: Skill {idx}\n---\n")
        at_limit = zerochat.discover_skills(self.ctx)
        self.assertEqual(len(at_limit["skills"]), zerochat.MAX_SKILLS)
        self.assertFalse(at_limit["truncated"])
        self.assertNotIn("Only the first", at_limit["block"])

        _write_skill(self.skills_dir, "s-999", "---\nname: s-999\ndescription: Extra\n---\n")
        over_limit = zerochat.discover_skills(self.ctx)
        self.assertEqual(len(over_limit["skills"]), zerochat.MAX_SKILLS)
        self.assertTrue(over_limit["truncated"])
        self.assertNotIn("s-999", [item["name"] for item in over_limit["skills"]])
        self.assertIn(f"[Only the first {zerochat.MAX_SKILLS} skills are listed.]", over_limit["block"])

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
        self.assertEqual(switch_result["skills"], {"skills": [], "truncated": False, "block": ""})

        # La credencial del runner puede invocar zerochat/skills/list.
        runner_grant = zerochat.TokenGrant(
            token="tok", kind="runner", date="2026-12-13", created_at=0.0,
            run_id="run-1", conversation_id="conv-1", project=self.ctx.key,
        )
        self.assertTrue(runner_grant.allows("zerochat/skills/list", {}))


if __name__ == "__main__":
    unittest.main()
