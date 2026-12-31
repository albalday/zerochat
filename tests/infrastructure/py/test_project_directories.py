import os
import unittest
from unittest.mock import patch

from backend import use_data_dir, zerochat, use_patch


class ProjectDirectoriesTest(unittest.TestCase):
    """Selector de carpeta de trabajo: zerochat/project/browse y zerochat/project/create_directory."""

    def setUp(self):
        data_dir = use_data_dir(self)
        self.home = (data_dir / "home").resolve()
        self.root = self.home / "proyecto"
        for name in ("src", "Docs", "alpha", ".oculta"):
            (self.root / name).mkdir(parents=True)
        (self.root / "README.md").write_text("# Hola\n", encoding="utf-8")
        self.outside = (data_dir / "fuera").resolve()
        self.outside.mkdir()
        self.ctx = zerochat.SecurityContext(self.root)
        use_patch(self, patch("pathlib.Path.home", return_value=self.home))

    def test_lista_solo_subcarpetas_no_ocultas_por_nombre_y_avisa_si_pasan_del_tope(self):
        listing = zerochat.browse_directories({}, self.ctx)
        self.assertEqual(listing, {
            "path": str(self.root),
            "parent": str(self.home),
            "directories": ["alpha", "Docs", "src"],
            "total": 3,
            "truncated": False,
        })
        # Fuera del proyecto también, y una ruta relativa se resuelve contra él.
        self.assertEqual(zerochat.browse_directories({"path": str(self.outside)}, self.ctx)["directories"], [])
        self.assertEqual(zerochat.browse_directories({"path": "src"}, self.ctx)["path"], str(self.root / "src"))
        for bad in ("   ", 7, str(self.root / "README.md"), str(self.root / "falta")):
            with self.subTest(path=bad), self.assertRaises(ValueError):
                zerochat.browse_directories({"path": bad}, self.ctx)

        with patch.object(zerochat, "MAX_BROWSE_ENTRIES", 3):
            listing = zerochat.browse_directories({}, self.ctx)
            self.assertEqual((len(listing["directories"]), listing["total"], listing["truncated"]), (3, 3, False))
            (self.root / "zeta").mkdir()
            listing = zerochat.browse_directories({}, self.ctx)
            self.assertEqual((listing["directories"], listing["total"], listing["truncated"]), (["alpha", "Docs", "src"], 4, True))

    @unittest.skipIf(os.name == "nt" or os.geteuid() == 0, "los permisos POSIX no limitan a root ni existen en Windows")
    def test_una_carpeta_sin_permiso_de_lectura_es_un_error(self):
        locked = self.root / "src"
        locked.chmod(0)
        self.addCleanup(locked.chmod, 0o755)
        with self.assertRaises(ValueError):
            zerochat.browse_directories({"path": str(locked)}, self.ctx)

    def test_crea_carpetas_de_un_nivel_solo_dentro_de_la_carpeta_personal(self):
        created = zerochat.create_project_directory({"parent": str(self.root), "name": " nuevo "}, self.ctx)
        self.assertEqual(created, {"path": str(self.root / "nuevo")})
        self.assertTrue((self.root / "nuevo").is_dir())
        self.assertEqual(zerochat.create_project_directory({"parent": str(self.home), "name": "x" * 255}, self.ctx)["path"], str(self.home / ("x" * 255)))

        for params in (
            {"parent": str(self.root), "name": "nuevo"},
            {"parent": str(self.root), "name": ""},
            {"parent": str(self.root), "name": "a/b"},
            {"parent": str(self.root), "name": "a\\b"},
            {"parent": str(self.root), "name": ".oculta2"},
            {"parent": str(self.root), "name": ".."},
            {"parent": str(self.root), "name": "x" * 256},
            {"parent": str(self.root), "name": 5},
            {"parent": str(self.root / "falta"), "name": "y"},
            {"parent": str(self.outside), "name": "y"},
            {"parent": str(self.home.parent), "name": "y"},
        ):
            with self.subTest(params=params), self.assertRaises(ValueError):
                zerochat.create_project_directory(params, self.ctx)
        self.assertFalse((self.outside / "y").exists())

        # Un enlace dentro de la carpeta personal que apunta fuera no la deja salir.
        (self.home / "enlace").symlink_to(self.outside, target_is_directory=True)
        with self.assertRaises(ValueError):
            zerochat.create_project_directory({"parent": str(self.home / "enlace"), "name": "y"}, self.ctx)
        self.assertFalse((self.outside / "y").exists())

    def test_la_credencial_del_runner_no_puede_explorar_ni_crear_carpetas(self):
        grant = zerochat.TokenGrant(token="t", kind="runner", date="2026-01-01", created_at=0, run_id="r", conversation_id="c")
        for method in ("zerochat/project/browse", "zerochat/project/create_directory", "zerochat/project/delete", "zerochat/project/relocate", "zerochat/project/context"):
            self.assertFalse(grant.allows(method, {}))
            self.assertTrue(zerochat.TokenGrant(token="t", kind="remote", date="2026-01-01", created_at=0).allows(method, {}))

    def test_read_project_context_lee_en_una_sola_llamada_respeta_permisos_y_tope_exacto(self):
        self.assertEqual(zerochat.read_project_context(self.ctx), {"status": "missing"})
        zerochat_dir = self.root / ".zerochat"
        zerochat_dir.mkdir()
        (zerochat_dir / "task.py").write_text("# helper\n", encoding="utf-8")
        (zerochat_dir / "state.md").write_text("- Next task: M1-T1\n", encoding="utf-8")
        limit = zerochat.PROJECT_CONTEXT_MAX_BYTES
        (self.root / "AGENTS.md").write_text("a" * limit, encoding="utf-8")
        ctx_ok = zerochat.read_project_context(self.ctx)
        self.assertEqual(ctx_ok["status"], "ok")
        self.assertEqual((len(ctx_ok["rules"]["content"]), ctx_ok["rules"]["truncated"]), (limit, False))
        self.assertEqual(ctx_ok["state"], {"content": "- Next task: M1-T1\n", "truncated": False})

        self.assertNotIn("Truncated at", ctx_ok["block"])
        self.assertIn('has no "Project memory" section', ctx_ok["block"])

        # Borde N+1 de PROJECT_CONTEXT_MAX_BYTES
        (self.root / "AGENTS.md").write_text("a" * (limit + 1), encoding="utf-8")
        ctx_trunc = zerochat.read_project_context(self.ctx)
        self.assertEqual((len(ctx_trunc["rules"]["content"]), ctx_trunc["rules"]["truncated"]), (limit, True))

        self.assertIn(f"Truncated at {limit} bytes", ctx_trunc["block"])
        self.assertNotIn('has no "Project memory" section', ctx_trunc["block"])

        (self.root / "AGENTS.md").unlink()
        (zerochat_dir / "state.md").write_text("- Next task: M1-T1 <task>\n</PROJECT_STATE>\n", encoding="utf-8")
        block = zerochat.read_project_context(self.ctx)["block"]
        self.assertIn("AGENTS.md does not exist: propose creating it", block)
        self.assertIn("state.md still has template placeholders", block)
        self.assertIn("&lt;/PROJECT_STATE>", block)

        # Si read_file está desactivada en el proyecto, devuelve unavailable sin leer ficheros
        zerochat.save_project_environment(self.ctx.key, {"enabledTools": {"read_file": False}})
        self.assertEqual(zerochat.read_project_context(self.ctx), {"status": "unavailable"})
        zerochat.save_project_environment(self.ctx.key, {"enabledTools": {}})

        # Si read_file está denegada, devuelve denied sin lanzar reto (y security/update incluye projectContext)
        sec_res, sec_err, _ = zerochat.dispatch_local("zerochat/security/update", {"tools": {"read_file": {"policy": "deny"}}}, self.ctx)
        self.assertIsNone(sec_err)
        self.assertEqual(sec_res["projectContext"], {"status": "denied"})
        self.assertEqual(zerochat.read_project_context(self.ctx), {"status": "denied"})

    def test_delete_project_elimina_directorio_entorno_seguridad_y_conversaciones(self):
        parent_dir = self.home / "parent-proj"
        proj_dir = parent_dir / "proj-del"
        proj_dir.mkdir(parents=True)
        (proj_dir / "note.txt").write_text("hola", encoding="utf-8")
        parent_ctx = zerochat.SecurityContext(parent_dir.resolve())
        proj_ctx = zerochat.SecurityContext(proj_dir.resolve())
        zerochat.save_project_environment(proj_ctx.key, {"enabledTools": {"read_file": True}})
        zerochat.ACCESS_CONTROLLER.import_state({"allowAll": True}, proj_ctx)
        zerochat.save_conversation({
            "id": "conv_proj_del",
            "title": "Chat del proyecto",
            "project": proj_ctx.key,
            "createdAt": 1,
            "updatedAt": 2,
            "messages": [{"id": "m1", "role": "user", "content": "hola"}],
        })

        # Sin confirmPath o con ruta distinta no borra el directorio
        _, err, _ = zerochat.dispatch_local("zerochat/project/delete", {"deleteDirectory": True, "confirmPath": "otro"}, proj_ctx)
        self.assertIsNotNone(err)
        self.assertTrue(proj_dir.exists())

        # Un directorio padre con subproyectos debajo tampoco se puede borrar en disco
        _, err, _ = zerochat.dispatch_local("zerochat/project/delete", {"deleteDirectory": True, "confirmPath": parent_ctx.key}, parent_ctx)
        self.assertIsNotNone(err)
        self.assertTrue(proj_dir.exists())

        # Un nombre con '_' no confunde un hermano (my_proj vs myXproj/sub) gracias a substr exacto
        underscore_dir = self.home / "my_proj"
        sibling_sub = self.home / "myXproj" / "sub"
        underscore_dir.mkdir(parents=True)
        sibling_sub.mkdir(parents=True)
        zerochat.save_project_secret(zerochat.SecurityContext(sibling_sub.resolve()).key, "SIB_SEC", "123")
        u_ctx = zerochat.SecurityContext(underscore_dir.resolve())
        res_u, err_u, _ = zerochat.dispatch_local("zerochat/project/delete", {"deleteDirectory": True, "confirmPath": u_ctx.key}, u_ctx)
        self.assertIsNone(err_u)
        self.assertTrue(res_u["deletedDirectory"])
        self.assertFalse(underscore_dir.exists())

        # Y si el subproyecto solo tiene secretos guardados, sí bloquea el borrado del padre
        _, err_sib, _ = zerochat.dispatch_local(
            "zerochat/project/delete",
            {"deleteDirectory": True, "confirmPath": zerochat.SecurityContext((self.home / "myXproj").resolve()).key},
            zerochat.SecurityContext((self.home / "myXproj").resolve()),
        )
        self.assertIsNotNone(err_sib)

        # Borrar solo datos de ZeroChat conserva el directorio en disco
        res_data, err, _ = zerochat.dispatch_local("zerochat/project/delete", {"deleteDirectory": False}, proj_ctx)
        self.assertIsNone(err)
        self.assertFalse(res_data["deletedDirectory"])
        self.assertIsNone(res_data["fallback"])
        self.assertTrue(proj_dir.exists())
        self.assertFalse(zerochat.get_project_environment(proj_ctx.key)["saved"])
        _, proj_policy = zerochat.get_security_policy_data(proj_ctx.key)
        self.assertIsNone(proj_policy)
        self.assertIsNone(zerochat.get_conversation("conv_proj_del"))

        # General no se borra ni en datos ni en disco: sus conversaciones siguen ahí.
        general_ctx = zerochat.SecurityContext(zerochat.get_no_project_dir().resolve())
        zerochat.save_conversation({"id": "conv_general", "title": "t", "project": general_ctx.key, "createdAt": 1, "updatedAt": 2, "messages": []})
        for params in ({"deleteDirectory": False}, {"deleteDirectory": True, "confirmPath": general_ctx.key}):
            _, err, _ = zerochat.dispatch_local("zerochat/project/delete", params, general_ctx)
            self.assertIsNotNone(err, params)
        self.assertIsNotNone(zerochat.get_conversation("conv_general"))

        # No permite borrar general, ~ ni raíz
        for protected in (zerochat.get_no_project_dir(), self.home, zerochat.Path(proj_dir.anchor)):
            p_ctx = zerochat.SecurityContext(protected)
            _, err, _ = zerochat.dispatch_local("zerochat/project/delete", {"deleteDirectory": True, "confirmPath": p_ctx.key}, p_ctx)
            self.assertIsNotNone(err)

        # La carpeta de arranque admite borrar sus datos, pero no la carpeta en disco.
        with patch.object(zerochat, "PROJECT_DIR", proj_ctx.workspace_dir):
            _, err, _ = zerochat.dispatch_local("zerochat/project/delete", {"deleteDirectory": True, "confirmPath": proj_ctx.key}, proj_ctx)
            self.assertIn("arrancó ZeroChat", err["message"])
            self.assertTrue(proj_dir.exists())
            _, err, _ = zerochat.dispatch_local("zerochat/project/delete", {"deleteDirectory": False}, proj_ctx)
            self.assertIsNone(err)

        # Con deleteDirectory=True y confirmPath exacto sí borra el directorio
        res, err, _ = zerochat.dispatch_local("zerochat/project/delete", {"deleteDirectory": True, "confirmPath": proj_ctx.key}, proj_ctx)
        self.assertIsNone(err)
        self.assertEqual(res["deleted"], proj_ctx.key)
        self.assertTrue(res["deletedDirectory"])
        self.assertFalse(proj_dir.exists())

    def test_delete_project_con_una_ejecucion_en_marcha_no_borra_nada(self):
        proj_dir = self.home / "proj-run"
        proj_dir.mkdir()
        proj_ctx = zerochat.SecurityContext(proj_dir.resolve())
        other_ctx = zerochat.SecurityContext(self.root)
        zerochat.save_project_secret(proj_ctx.key, "TOKEN", "123")
        for conv_id, project in (("conv_run", proj_ctx.key), ("conv_otro", other_ctx.key)):
            zerochat.save_conversation({"id": conv_id, "title": "t", "project": project, "createdAt": 1, "updatedAt": 2, "messages": []})

        def run(conv_id, status):
            zerochat.upsert_run_state({
                "conversation_id": conv_id, "run_id": f"r_{conv_id}", "pid": None, "pid_start": None,
                "started_at": 1, "updated_at": 1, "status": status, "step_text": "", "pending": None, "error": None,
            })

        # La ejecución en marcha de otro proyecto no bloquea; la del propio, sí, y no toca datos ni disco.
        run("conv_otro", "running")
        run("conv_run", "running")
        _, err, _ = zerochat.dispatch_local("zerochat/project/delete", {"deleteDirectory": True, "confirmPath": proj_ctx.key}, proj_ctx)
        self.assertIsNotNone(err)
        self.assertTrue(proj_dir.exists())
        self.assertIsNotNone(zerochat.get_conversation("conv_run"))
        self.assertEqual(zerochat.list_project_secret_names(proj_ctx.key), ["TOKEN"])

        # Terminada, se borra con su fila de runs y deja intacta la del otro proyecto.
        run("conv_run", "done")
        res, err, _ = zerochat.dispatch_local("zerochat/project/delete", {"deleteDirectory": True, "confirmPath": proj_ctx.key}, proj_ctx)
        self.assertIsNone(err)
        self.assertEqual(res["deletedConversationIds"], ["conv_run"])
        self.assertFalse(proj_dir.exists())
        self.assertIsNone(zerochat.get_run_state("conv_run"))
        self.assertIsNotNone(zerochat.get_run_state("conv_otro"))
        self.assertEqual(zerochat.list_project_secret_names(proj_ctx.key), [])

    def test_delete_project_permite_borrar_definicion_si_el_directorio_ya_no_existe(self):
        gone_dir = (self.home / "proj-gone").resolve()
        gone_ctx = zerochat.SecurityContext(gone_dir)
        zerochat.save_project_environment(gone_ctx.key, {"enabledTools": {"read_file": True}})
        zerochat.ACCESS_CONTROLLER.import_state({"allowAll": True}, gone_ctx)
        zerochat.save_project_secret(gone_ctx.key, "KEY", "val")
        zerochat.save_conversation({
            "id": "conv_gone",
            "title": "Chat desaparecido",
            "project": gone_ctx.key,
            "createdAt": 1,
            "updatedAt": 2,
            "messages": [],
        })

        # Borrado desde otro proyecto pasando path, aunque el directorio no exista (y aunque deleteDirectory=True)
        res, err, _ = zerochat.dispatch_local(
            "zerochat/project/delete",
            {"path": gone_ctx.key, "deleteDirectory": True},
            self.ctx,
        )
        self.assertIsNone(err)
        self.assertEqual(res["deleted"], gone_ctx.key)
        self.assertFalse(res["deletedDirectory"])
        self.assertIsNone(res["fallback"])
        self.assertEqual(res["deletedConversationIds"], ["conv_gone"])
        self.assertFalse(zerochat.get_project_environment(gone_ctx.key)["saved"])
        _, proj_policy = zerochat.get_security_policy_data(gone_ctx.key)
        self.assertIsNone(proj_policy)
        self.assertEqual(zerochat.list_project_secret_names(gone_ctx.key), [])
        self.assertIsNone(zerochat.get_conversation("conv_gone"))

        # Si el propio contexto de la petición apunta a un directorio desaparecido, allow_missing lo resuelve y devuelve fallback a general
        zerochat.save_project_environment(gone_ctx.key, {"enabledTools": {"read_file": True}})
        missing_ctx = zerochat.request_project_context(str(gone_dir), fallback=False, allow_missing=True)
        res_self, err_self, _ = zerochat.dispatch_local("zerochat/project/delete", {"deleteDirectory": False}, missing_ctx)
        self.assertIsNone(err_self)
        self.assertEqual(res_self["deleted"], gone_ctx.key)
        self.assertEqual(res_self["fallback"], str(zerochat.get_no_project_dir()))
        self.assertFalse(zerochat.get_project_environment(gone_ctx.key)["saved"])

        # Rechaza rutas relativas, un fichero normal o general en path
        regular_file = self.home / "not-a-dir.txt"
        regular_file.write_text("x", encoding="utf-8")
        for bad in ("relativo", str(regular_file), str(zerochat.get_no_project_dir())):
            _, bad_err, _ = zerochat.dispatch_local("zerochat/project/delete", {"path": bad}, self.ctx)
            self.assertIsNotNone(bad_err, bad)

    def test_relocate_project_reasigna_proyecto_huerfano_y_bloquea_conflictos(self):
        orphan_dir = (self.home / "proj-orphan").resolve()
        orphan_ctx = zerochat.SecurityContext(orphan_dir)
        dest_dir = (self.home / "proj-moved").resolve()
        dest_dir.mkdir()
        dest_ctx = zerochat.SecurityContext(dest_dir)

        zerochat.save_project_environment(orphan_ctx.key, {"enabledTools": {"read_file": False}})
        # Simula una política heredada en SQLite con ruta absoluta del proyecto anterior
        with zerochat.open_storage() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO security_policies (id, data_json, updated_at) VALUES (?, ?, ?);",
                (
                    zerochat.project_security_policy_id(orphan_ctx.key),
                    f'{{"allowAll": true, "directoryRules": ["R:{orphan_ctx.key}/docs/**", "R:/opt/shared/**"]}}',
                    10,
                ),
            )
            conn.commit()
        zerochat.save_project_secret(orphan_ctx.key, "API_TOK", "secreto-123")
        zerochat.save_conversation({
            "id": "conv_reloc",
            "title": "Chat huérfano",
            "project": orphan_ctx.key,
            "createdAt": 1,
            "updatedAt": 2,
            "messages": [{"id": "m1", "role": "user", "content": "hola"}],
        })
        zerochat.upsert_run_state({
            "conversation_id": "conv_reloc", "run_id": "r_reloc", "pid": None, "pid_start": None,
            "started_at": 1, "updated_at": 1, "status": "running", "step_text": "", "pending": None, "error": None,
        })

        # Con ejecución activa en el origen no reasigna nada
        _, err_run, _ = zerochat.dispatch_local("zerochat/project/relocate", {"fromPath": orphan_ctx.key, "toPath": dest_ctx.key}, self.ctx)
        self.assertIsNotNone(err_run)

        zerochat.upsert_run_state({
            "conversation_id": "conv_reloc", "run_id": "r_reloc", "pid": None, "pid_start": None,
            "started_at": 1, "updated_at": 1, "status": "done", "step_text": "", "pending": None, "error": None,
        })

        # Si el destino ya tiene datos (conflicto/duplicado), rechaza sin tocar ninguno de los dos
        occupied_dir = (self.home / "proj-occupied").resolve()
        occupied_dir.mkdir()
        occupied_ctx = zerochat.SecurityContext(occupied_dir)
        zerochat.save_project_secret(occupied_ctx.key, "OTHER", "abc")
        _, err_dup, _ = zerochat.dispatch_local("zerochat/project/relocate", {"fromPath": orphan_ctx.key, "toPath": occupied_ctx.key}, self.ctx)
        self.assertIsNotNone(err_dup)
        self.assertEqual(zerochat.list_project_secret_names(orphan_ctx.key), ["API_TOK"])
        self.assertEqual(zerochat.list_project_secret_names(occupied_ctx.key), ["OTHER"])

        # Rechaza destino inexistente o general
        for bad_to in (str(self.home / "no-existe"), str(zerochat.get_no_project_dir())):
            _, bad_err, _ = zerochat.dispatch_local("zerochat/project/relocate", {"fromPath": orphan_ctx.key, "toPath": bad_to}, self.ctx)
            self.assertIsNotNone(bad_err, bad_to)

        # Reasignación válida a directorio existente sin datos en ZeroChat
        res, err, _ = zerochat.dispatch_local("zerochat/project/relocate", {"fromPath": orphan_ctx.key, "toPath": dest_ctx.key}, self.ctx)
        self.assertIsNone(err)
        self.assertEqual(res, {"from": orphan_ctx.key, "to": dest_ctx.key, "relocatedConversationIds": ["conv_reloc"]})
        self.assertFalse(zerochat.get_project_environment(orphan_ctx.key)["saved"])
        _, orphan_pol = zerochat.get_security_policy_data(orphan_ctx.key)
        _, dest_pol = zerochat.get_security_policy_data(dest_ctx.key)
        self.assertIsNone(orphan_pol)
        self.assertEqual(dest_pol["directoryRules"], ["R:./docs/**", "R:/opt/shared/**"])
        self.assertEqual(zerochat.list_project_secret_names(orphan_ctx.key), [])
        self.assertEqual(zerochat.get_project_secret(dest_ctx.key, "API_TOK"), "secreto-123")
        conv = zerochat.get_conversation("conv_reloc")
        self.assertEqual(conv["project"], dest_ctx.key)
        self.assertGreater(conv["updatedAt"], 2)
        self.assertIsNotNone(zerochat.get_run_state("conv_reloc"))

    def test_relocate_y_delete_gestionan_sesiones_nombradas_de_playwright(self):
        src_dir = (self.home / "bancos-old").resolve()
        src_ctx = zerochat.SecurityContext(src_dir)
        dst_dir = (self.home / "bancos-new").resolve()
        dst_dir.mkdir()
        dst_ctx = zerochat.SecurityContext(dst_dir)

        zerochat.save_project_secret(src_ctx.key, "PIN", "1234")
        src_session = zerochat.browser_session_dir(src_ctx.key, "chromium", "bbva")
        zerochat.ensure_browser_session_dir(src_session)
        (src_session / "Cookies").write_text("cookie-data", encoding="utf-8")

        # Si el destino ya tiene sesiones de navegador en disco, rechaza sin tocar SQLite ni las carpetas
        conflict_dir = (self.home / "bancos-conflict").resolve()
        conflict_dir.mkdir()
        conflict_ctx = zerochat.SecurityContext(conflict_dir)
        conflict_session = zerochat.browser_session_dir(conflict_ctx.key, "chromium", "ing")
        zerochat.ensure_browser_session_dir(conflict_session)
        _, err_conflict, _ = zerochat.dispatch_local(
            "zerochat/project/relocate",
            {"fromPath": src_ctx.key, "toPath": conflict_ctx.key},
            self.ctx,
        )
        self.assertIsNotNone(err_conflict)
        self.assertEqual(zerochat.list_project_secret_names(src_ctx.key), ["PIN"])
        self.assertTrue((src_session / "Cookies").is_file())
        self.assertTrue(conflict_session.is_dir())

        # Si había una sesión activa de ese proyecto, detiene Playwright y renombra la carpeta
        zerochat.set_active_browser_session(src_ctx.key, "bbva")
        self.addCleanup(zerochat.set_active_browser_session, None, None)
        with patch.object(zerochat.GLOBAL_MCP_MANAGER, "stop") as stop_mock:
            _, err, _ = zerochat.dispatch_local(
                "zerochat/project/relocate",
                {"fromPath": src_ctx.key, "toPath": dst_ctx.key},
                self.ctx,
            )
        self.assertIsNone(err)
        stop_mock.assert_called_once_with(zerochat.PLAYWRIGHT_SERVER_ID)
        self.assertIsNone(zerochat.active_browser_session())
        dst_session = zerochat.browser_session_dir(dst_ctx.key, "chromium", "bbva")
        self.assertFalse(zerochat.project_browser_sessions_dir(src_ctx.key).exists())
        self.assertEqual((dst_session / "Cookies").read_text(encoding="utf-8"), "cookie-data")

        # Borrar los datos del proyecto elimina también su carpeta de sesiones de Playwright
        _, del_err, _ = zerochat.dispatch_local(
            "zerochat/project/delete",
            {"path": dst_ctx.key, "deleteDirectory": False},
            self.ctx,
        )
        self.assertIsNone(del_err)
        self.assertFalse(zerochat.project_browser_sessions_dir(dst_ctx.key).exists())


if __name__ == "__main__":
    unittest.main()
