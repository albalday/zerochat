from concurrent.futures import ThreadPoolExecutor
import json
import os
import stat
import threading
import unittest
from unittest import mock
from backend import use_data_dir, zerochat


class StorageEngineTest(unittest.TestCase):
    def setUp(self):
        self.data_dir = use_data_dir(self)
        self.storage_dir = self.data_dir / "storage"
        self.db_path = self.storage_dir / "zerochat.db"

    def test_inicializacion_esquema_y_permisos(self):
        # Una base nueva recibe el esquema completo como versión 14 y las migraciones posteriores, con permisos 0700/0600.
        with zerochat.open_storage() as conn:
            tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table';").fetchall()}
            migrations = {row["version"] for row in conn.execute("SELECT version FROM schema_migrations;").fetchall()}
        for expected_table in ("schema_migrations", "profiles", "conversations", "messages", "blobs", "conversation_blobs", "security_policies", "secrets", "project_environments", "settings", "runs"):
            self.assertIn(expected_table, tables)
        self.assertEqual(migrations, {16})
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE(self.storage_dir.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(self.db_path.stat().st_mode), 0o600)
            # SQLite puede borrar -wal/-shm entre procesos concurrentes mientras se aseguran permisos.
            wal_path = self.db_path.with_name(self.db_path.name + "-wal")
            wal_path.write_bytes(b"")
            orig_chmod = type(wal_path).chmod

            def unlink_wal_then_chmod(path, mode):
                if path == wal_path:
                    path.unlink(missing_ok=True)
                return orig_chmod(path, mode)

            with mock.patch.object(type(wal_path), "chmod", unlink_wal_then_chmod):
                with zerochat.open_storage():
                    pass

    def test_el_latido_sin_huerfanos_reutiliza_la_identidad_y_no_abre_transacciones_de_escritura(self):
        first_id = zerochat.get_server_id()
        self.assertTrue(first_id)
        with mock.patch.object(zerochat, "_immediate_transaction", side_effect=AssertionError("Escritura en lectura")):
            self.assertEqual(zerochat.live_state(zerochat.project_context())["serverId"], first_id)
        with mock.patch.dict(os.environ, {"ZEROCHAT_DATA_DIR": str(self.data_dir / "otra")}):
            self.assertNotEqual(zerochat.get_server_id(), first_id)
        self.assertEqual(zerochat.get_server_id(), first_id)

    def test_el_latido_usa_una_conexion_y_puede_leer_mientras_otro_hilo_escribe(self):
        zerochat.get_server_id()
        ctx = zerochat.project_context()
        expected = zerochat.conversations_revision()
        with ThreadPoolExecutor(max_workers=1) as executor:
            with zerochat.open_storage() as writer, zerochat._immediate_transaction(writer):
                writer.execute("UPDATE settings SET value_json = value_json + 1 WHERE key = ?;",
                               (zerochat._CONVERSATIONS_REVISION_KEY,))
                with mock.patch.object(zerochat, "open_storage", wraps=zerochat.open_storage) as opens:
                    snapshot = executor.submit(zerochat.live_state, ctx).result(timeout=3)
                opens.assert_called_once_with()
                self.assertEqual(snapshot["conversations_rev"], expected)
        self.assertEqual(zerochat.live_state(ctx)["conversations_rev"], str(int(expected) + 1))

    def test_las_instantaneas_concurrentes_se_publican_en_el_orden_de_lectura(self):
        zerochat.save_conversation({"id": "primera", "title": "primera", "updatedAt": 1}, [])
        before = zerochat.list_conversation_changes("")
        read_done = threading.Event()
        release = threading.Event()
        original = zerochat.list_conversations

        def delayed_read():
            headers = original()
            if threading.current_thread().name == "old-snapshot":
                read_done.set()
                if not release.wait(5):
                    raise RuntimeError("La lectura no se desbloqueó")
            return headers

        with mock.patch.object(zerochat, "list_conversations", side_effect=delayed_read):
            results = []
            old = threading.Thread(name="old-snapshot", target=lambda: results.append(zerochat.list_conversation_changes(before["snapshot"])))
            old.start()
            self.assertTrue(read_done.wait(5))
            zerochat.save_conversation({"id": "segunda", "title": "segunda", "updatedAt": 2}, [])
            with ThreadPoolExecutor(max_workers=1) as executor:
                newer = executor.submit(zerochat.list_conversation_changes, before["snapshot"])
                release.set()
                old.join(5)
                new_result = newer.result(timeout=5)
        delta = zerochat.list_conversation_changes(new_result["snapshot"])
        self.assertEqual(delta["deletedIds"], [])
        self.assertEqual(delta["conversations"], [])
        self.assertEqual(new_result["totalCount"], 2)

    def test_reemplazar_sqlite_invalida_la_identidad_y_las_instantaneas(self):
        first_id = zerochat.get_server_id()
        before = zerochat.list_conversation_changes("")
        replacement = self.storage_dir / "replacement.db"
        replacement.touch(mode=0o644)
        replacement.replace(self.db_path)

        self.assertNotEqual(zerochat.get_server_id(), first_id)
        after = zerochat.list_conversation_changes(before["snapshot"])
        self.assertNotEqual(after["snapshot"], before["snapshot"])
        self.assertEqual(after["conversations"], [])
        self.assertNotIn("deletedIds", after)
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE(self.db_path.stat().st_mode), 0o600)

    def test_guardar_listar_recuperar_actualizar_y_borrar_perfil_general(self):
        sample = {
            "name": "OpenAI GPT-4o",
            "description": "Perfil de prueba en backend",
            "updatedAt": 1700000123456,
            "settings": {
                "apiUrl": "https://api.openai.com/v1",
                "apiType": "openai",
                "model": "gpt-4o",
                "apiKey": "sk-secret-12345678"
            }
        }
        saved = zerochat.save_general_profile(sample)
        self.assertEqual(saved["id"], "profile:OpenAI%20GPT-4o")
        self.assertEqual(saved["name"], "OpenAI GPT-4o")
        self.assertEqual(saved["updatedAt"], 1700000123456)
        self.assertTrue(saved["general"])
        # Ni lo guardado ni el listado ni la búsqueda llevan la clave: solo hasApiKey.
        listed = zerochat.list_general_profiles()
        found_by_id = zerochat.get_general_profile(saved["id"])
        for profile in (saved, listed[0], found_by_id):
            self.assertNotIn("apiKey", profile["settings"])
            self.assertTrue(profile["hasApiKey"])
        self.assertEqual(len(listed), 1)
        self.assertEqual(zerochat.get_general_profile_with_key(saved["id"])["settings"]["apiKey"], "sk-secret-12345678")
        self.assertIsNone(zerochat.get_general_profile_with_key("inexistente"))
        # En disco va ofuscada: el texto de la clave no aparece en la base de datos.
        with zerochat.open_storage() as conn:
            stored = conn.execute("SELECT api_key FROM profiles WHERE id = ?;", (saved["id"],)).fetchone()["api_key"]
        self.assertTrue(stored.startswith(zerochat.OBFUSCATION_PREFIX))
        self.assertNotIn("sk-secret", stored)

        by_name = zerochat.get_general_profile_by_name("OpenAI GPT-4o")
        self.assertIsNotNone(by_name)
        self.assertEqual(by_name["id"], saved["id"])

        # Actualizar sin enviar apiKey conserva la existente; enviar "" la vacía
        updated = zerochat.save_general_profile({**saved, "updatedAt": 1700000999000, "description": "Descripción actualizada", "settings": {"model": "gpt-4.1"}})
        self.assertEqual(updated["updatedAt"], 1700000999000)
        self.assertEqual(updated["description"], "Descripción actualizada")
        self.assertEqual(zerochat.get_general_profile_with_key(saved["id"])["settings"]["apiKey"], "sk-secret-12345678")

        cleared_key = zerochat.save_general_profile({**updated, "settings": {"model": "gpt-4.1", "apiKey": ""}})
        self.assertFalse(cleared_key["hasApiKey"])
        self.assertEqual(zerochat.get_general_profile_with_key(saved["id"])["settings"]["apiKey"], "")

        self.assertTrue(zerochat.delete_general_profile(saved["id"]))
        self.assertEqual(len(zerochat.list_general_profiles()), 0)
        self.assertFalse(zerochat.delete_general_profile("inexistente"))

    def test_validacion_bordes_duplicados_espejo_y_bloqueo(self):
        for bad_ts in (0, -5, "123", True):
            with self.subTest(bad_ts=bad_ts):
                with self.assertRaises(ValueError):
                    zerochat.save_general_profile({"name": "Bad TS", "updatedAt": bad_ts, "settings": {}})
        # Borde exacto N y N+1 en nombre (128/129) y descripción (2048/2049)
        max_name = "a" * zerochat.MAX_PROFILE_NAME_LENGTH
        max_desc = "d" * zerochat.MAX_PROFILE_DESCRIPTION_LENGTH
        saved_max = zerochat.save_general_profile({
            "id": "profile:limites",
            "name": max_name,
            "description": max_desc,
            "settings": {}
        })
        self.assertEqual(len(saved_max["name"]), zerochat.MAX_PROFILE_NAME_LENGTH)
        self.assertEqual(len(saved_max["description"]), zerochat.MAX_PROFILE_DESCRIPTION_LENGTH)

        for label, bad_payload in (
            ("empty_name", {"name": "  ", "settings": {}}),
            ("name_N+1", {"name": "a" * (zerochat.MAX_PROFILE_NAME_LENGTH + 1), "settings": {}}),
            ("desc_N+1", {"name": "Valido", "description": "d" * (zerochat.MAX_PROFILE_DESCRIPTION_LENGTH + 1), "settings": {}}),
            ("duplicate_name", {"id": "profile:otro", "name": max_name, "settings": {}}),
        ):
            with self.subTest(case=label):
                with self.assertRaises(ValueError):
                    zerochat.save_general_profile(bad_payload)

        # Un perfil CLI tiene su dirección fija, solo admite un modelo válido y no lleva clave.
        for cli_type, cli_url, sample_model in (
            ("agy-cli", "agy-cli://local", "claude-sonnet-5-5-low"),
            ("codex-cli", "codex-cli://local", "gpt-6-luna"),
            ("claude-cli", "claude-cli://local", "claude-sonnet-5-5"),
        ):
            agent = {"name": f"Agent-{cli_type}", "settings": {"apiType": cli_type, "apiUrl": cli_url, "model": sample_model}}
            self.assertEqual(zerochat.save_general_profile(agent)["settings"]["model"], sample_model)
            for label, settings in (
                ("direccion", {"apiType": cli_type, "apiUrl": f"{cli_type}://otra", "model": "m"}),
                ("sin_url", {"apiType": cli_type, "model": "m"}),
                ("modelo", {"apiType": cli_type, "apiUrl": cli_url, "model": "Invalid Model"}),
                ("clave", {"apiType": cli_type, "apiUrl": cli_url, "apiKey": "sk-x"}),
            ):
                with self.subTest(case=f"{cli_type} {label}"):
                    with self.assertRaises(ValueError):
                        zerochat.save_general_profile({"name": "CLI malo", "settings": settings})

        # Un perfil bloqueado no admite cambios pero puede borrarse
        locked = zerochat.save_general_profile({
            "id": "profile:locked",
            "name": "Bloqueado",
            "settings": {"apiKey": "sk-lock", "apiKeyLocked": True}
        })
        with self.assertRaises(ValueError):
            zerochat.save_general_profile({**locked, "description": "Intento de cambio"})
        self.assertTrue(zerochat.delete_general_profile(locked["id"]))

    def test_rpc_dispatch_profiles_crud(self):
        payload = {
            "name": "Claude Sonnet",
            "description": "Perfil general via RPC",
            "settings": {"apiUrl": "https://api.anthropic.com/v1", "model": "claude-3-5-sonnet", "apiKey": "sk-ant-test"}
        }
        res, err, _ = zerochat.dispatch_profiles("zerochat/profiles/save", {"profile": payload})
        self.assertIsNone(err)
        self.assertEqual(res["profile"]["name"], "Claude Sonnet")
        prof_id = res["profile"]["id"]

        res, err, _ = zerochat.dispatch_profiles("zerochat/profiles/list", {})
        self.assertIsNone(err)
        self.assertEqual(len(res["profiles"]), 1)
        self.assertNotIn("apiKey", res["profiles"][0]["settings"])
        self.assertTrue(res["profiles"][0]["hasApiKey"])

        # Solo reveal, que se usa al pulsar Editar, entrega la clave a la interfaz, y lo deja en el registro.
        with mock.patch.object(zerochat, "log_event") as logged:
            res, err, _ = zerochat.dispatch_profiles("zerochat/profiles/reveal", {"id": prof_id})
        self.assertIsNone(err)
        self.assertEqual(res["profile"]["settings"]["apiKey"], "sk-ant-test")
        self.assertIn("Claude Sonnet", logged.call_args.args[0])
        _, err, _ = zerochat.dispatch_profiles("zerochat/profiles/reveal", {"id": "profile:inexistente"})
        self.assertEqual(err["code"], zerochat.INVALID_PARAMS)

        res, err, _ = zerochat.dispatch_profiles("zerochat/profiles/delete", {"id": prof_id})
        self.assertIsNone(err)
        self.assertTrue(res["deleted"])

    def test_rpc_dispatch_conversations_crud(self):
        # 1. Guardar conversación mediante dispatch_local
        payload1 = {
            "conversation": {"id": "rpc_conv_1", "title": "Conversación RPC", "createdAt": 1700000000000, "updatedAt": 1700000001000},
            "messages": [{"id": "m1", "role": "user", "content": "Hola desde RPC"}]
        }
        res, err, _ = zerochat.dispatch_local("zerochat/conversations/save", payload1, zerochat.project_context())
        self.assertIsNone(err)
        self.assertEqual(res["conversation"]["id"], "rpc_conv_1")
        self.assertEqual(res["conversation"]["title"], "Conversación RPC")
        self.assertEqual(res["conversation"]["messageCount"], 1)

        # 2. Guardar segunda conversación
        payload2 = {
            "conversation": {
                "id": "rpc_conv_2",
                "title": "Segunda conversación de prueba",
                "createdAt": 1700000002000,
                "updatedAt": 1700000003000
            },
            "messages": [{"id": "m2", "role": "user", "content": "Otro mensaje"}]
        }
        res, err, _ = zerochat.dispatch_conversations("zerochat/conversations/save", payload2)
        self.assertIsNone(err)
        self.assertEqual(res["conversation"]["id"], "rpc_conv_2")
        self.assertEqual(res["conversation"]["messageCount"], 1)

        # 3. Listar conversaciones
        res, err, _ = zerochat.dispatch_local("zerochat/conversations/list", {}, zerochat.project_context())
        self.assertIsNone(err)
        self.assertEqual(len(res["conversations"]), 2)
        self.assertEqual(res["conversations"][0]["id"], "rpc_conv_2")

        # 4. Obtener conversación completa por id
        res, err, _ = zerochat.dispatch_local("zerochat/conversations/get", {"id": "rpc_conv_1"}, zerochat.project_context())
        self.assertIsNone(err)
        self.assertIsNotNone(res["conversation"])
        self.assertEqual(res["conversation"]["id"], "rpc_conv_1")
        self.assertEqual(len(res["conversation"]["history"]), 1)
        self.assertEqual(res["conversation"]["history"][0]["content"], "Hola desde RPC")

        res_inexist, err_inexist, _ = zerochat.dispatch_conversations("zerochat/conversations/get", {"id": "inexistente"})
        self.assertIsNone(err_inexist)
        self.assertIsNone(res_inexist["conversation"])

        # 5. Renombrar conversación
        res, err, _ = zerochat.dispatch_local("zerochat/conversations/rename", {"id": "rpc_conv_1", "title": "Título Modificado"}, zerochat.project_context())
        self.assertIsNone(err)
        self.assertTrue(res["renamed"])
        self.assertIsInstance(res.get("updatedAt"), int)

        res_get, _, _ = zerochat.dispatch_conversations("zerochat/conversations/get", {"id": "rpc_conv_1"})
        self.assertEqual(res_get["conversation"]["title"], "Título Modificado")
        self.assertEqual(res_get["conversation"]["updatedAt"], res["updatedAt"])

        res_ren_inexist, err, _ = zerochat.dispatch_conversations("zerochat/conversations/rename", {"id": "inexistente", "title": "Nuevo"})
        self.assertIsNone(err)
        self.assertFalse(res_ren_inexist["renamed"])

        # 6. Borrar una conversación
        res, err, _ = zerochat.dispatch_local("zerochat/conversations/delete", {"id": "rpc_conv_1"}, zerochat.project_context())
        self.assertIsNone(err)
        self.assertTrue(res["deleted"])

        res_del_inexist, err, _ = zerochat.dispatch_conversations("zerochat/conversations/delete", {"id": "rpc_conv_1"})
        self.assertIsNone(err)
        self.assertFalse(res_del_inexist["deleted"])

        # 7. Borrar todos los chats
        res, err, _ = zerochat.dispatch_conversations("zerochat/conversations/delete", {"all": True, "agents": False})
        self.assertIsNone(err)
        self.assertTrue(res["deleted"])
        self.assertEqual(res["count"], 1)

        res_empty, _, _ = zerochat.dispatch_conversations("zerochat/conversations/list", {})
        self.assertEqual(len(res_empty["conversations"]), 0)

    def test_lista_incremental_detecta_cambios_con_la_misma_fecha_y_borrados_con_el_mismo_recuento(self):
        def read(cursor):
            result, error, _ = zerochat.dispatch_conversations("zerochat/conversations/list", {"sinceSnapshot": cursor})
            self.assertIsNone(error)
            return result

        for conv_id, date in (("antigua", 100), ("borrada", 200), ("intacta", 300)):
            zerochat.save_conversation({"id": conv_id, "title": conv_id, "updatedAt": date}, [])
        before = read("")
        self.assertNotIn("deletedIds", before)
        self.assertEqual(len(before["conversations"]), 3)
        zerochat.save_conversation({"id": "antigua", "title": "actualizada", "updatedAt": 100}, [])
        zerochat.delete_conversation("borrada")
        zerochat.save_conversation({"id": "añadida", "title": "nueva", "updatedAt": 200}, [])

        delta = read(before["snapshot"])
        self.assertEqual(delta["totalCount"], 3)
        self.assertEqual(delta["deletedIds"], ["borrada"])
        self.assertEqual([(header["id"], header["title"]) for header in delta["conversations"]],
                         [("añadida", "nueva"), ("antigua", "actualizada")])
        self.assertEqual(read(delta["snapshot"]), {
            "snapshot": delta["snapshot"], "totalCount": 3, "deletedIds": [], "conversations": []})

        for n in range(zerochat._MAX_CONVERSATION_SNAPSHOTS):
            zerochat.save_conversation({"id": "antigua", "title": str(n), "updatedAt": 100}, [])
            read("")
        expired = read(before["snapshot"])
        self.assertNotIn("deletedIds", expired)
        self.assertEqual(len(expired["conversations"]), 3)

    def test_rpc_dispatch_conversations_validaciones(self):
        # get: id vacío o ausente (-32602)
        for bad_id in ({}, {"id": ""}, {"id": "   "}, {"id": 123}):
            with self.subTest(bad_id=bad_id):
                _, err, _ = zerochat.dispatch_conversations("zerochat/conversations/get", bad_id)
                self.assertIsNotNone(err)
                self.assertEqual(err["code"], -32602)

        # save: conversation no objeto o ausente (-32602)
        for bad_conv in ({}, {"conversation": None}, {"conversation": "no-dict"}):
            with self.subTest(bad_conv=bad_conv):
                _, err, _ = zerochat.dispatch_conversations("zerochat/conversations/save", bad_conv)
                self.assertIsNotNone(err)
                self.assertEqual(err["code"], -32602)

        # save: messages no lista (-32602)
        _, err, _ = zerochat.dispatch_conversations("zerochat/conversations/save", {"conversation": {"id": "x"}, "messages": "no-lista"})
        self.assertIsNotNone(err)
        self.assertEqual(err["code"], -32602)

        # save: límite de título N+1 (-32602)
        _, err, _ = zerochat.dispatch_conversations("zerochat/conversations/save", {
            "conversation": {"id": "x", "title": "t" * (zerochat.MAX_CONVERSATION_TITLE_LENGTH + 1)}
        })
        self.assertIsNotNone(err)
        self.assertEqual(err["code"], -32602)

        # rename: id o título vacío (-32602)
        for bad_rename in (
            {"id": "x", "title": ""},
            {"id": "x", "title": "   "},
            {"id": "", "title": "Valido"},
            {"id": 12, "title": "Valido"},
            {"id": "x", "title": 123}
        ):
            with self.subTest(bad_rename=bad_rename):
                _, err, _ = zerochat.dispatch_conversations("zerochat/conversations/rename", bad_rename)
                self.assertIsNotNone(err)
                self.assertEqual(err["code"], -32602)

        # rename: título N+1 (-32602)
        _, err, _ = zerochat.dispatch_conversations("zerochat/conversations/rename", {
            "id": "x",
            "title": "t" * (zerochat.MAX_CONVERSATION_TITLE_LENGTH + 1)
        })
        self.assertIsNotNone(err)
        self.assertEqual(err["code"], -32602)

        # delete: id vacío sin all=True (-32602)
        # En bloque exige el historial (agents): nunca borra chats y agentes a la vez.
        for bad_delete in ({}, {"id": ""}, {"id": "   "}, {"id": 123}, {"all": True}, {"project": "/p"}, {"all": True, "agents": "si"}):
            with self.subTest(bad_delete=bad_delete):
                _, err, _ = zerochat.dispatch_conversations("zerochat/conversations/delete", bad_delete)
                self.assertIsNotNone(err)
                self.assertEqual(err["code"], -32602)

        # método no soportado (-32601)
        _, err, _ = zerochat.dispatch_conversations("zerochat/conversations/desconocido", {})
        self.assertIsNotNone(err)
        self.assertEqual(err["code"], -32601)

    def test_cli_resolucion_perfiles(self):
        parser = zerochat.build_parser()
        # Sin --profile y sin local guardado en SQLite, falla con RUN_EXIT_ARGS (4).
        with self.assertRaises(SystemExit) as missing_default:
            zerochat.run_session_from_args(parser, parser.parse_args(["--prompt", "Hola"]))
        self.assertEqual(missing_default.exception.code, zerochat.RUN_EXIT_ARGS)

        zerochat.save_general_profile({
            "name": "DeepSeek",
            "settings": {"apiUrl": "https://api.deepseek.com", "model": "deepseek-chat", "apiKey": "sk-ds-key"}
        })
        zerochat.save_general_profile({
            "name": "local",
            "settings": {"apiUrl": "http://localhost:1234/v1", "model": "local-model"}
        })

        default_session = zerochat.run_session_from_args(parser, parser.parse_args(["--prompt", "Hola"]))
        self.assertEqual(default_session.profile, "local")

        args = parser.parse_args(["--prompt", "Hola", "--profile", "DeepSeek"])
        session = zerochat.run_session_from_args(parser, args)
        self.assertIsNotNone(session)
        self.assertEqual(session.profile, "DeepSeek")

        args_unknown = parser.parse_args(["--prompt", "Hola", "--profile", "Desconocido"])
        session_unknown = zerochat.run_session_from_args(parser, args_unknown)
        self.assertEqual(session_unknown.profile, "Desconocido")

    def test_guardar_listar_recuperar_actualizar_renombrar_y_borrar_conversacion(self):
        meta = {
            "id": "session_test_123",
            "title": "Conversación de prueba",
            "createdAt": 1700000000000,
            "updatedAt": 1700000001000,
            "profileId": "deepseek",
            "reasoningEffort": "high",
            "serverRun": True
        }
        messages = [
            {"id": "system_root", "role": "system", "content": "Prompt del sistema"},
            {"id": "msg_1", "role": "user", "content": "¿Cómo estás?"},
            {"id": "msg_2", "role": "assistant", "content": "¡Bien! ¿En qué te ayudo?", "tool_calls": [{"id": "call_1", "name": "test"}]}
        ]
        saved = zerochat.save_conversation(meta, messages)
        self.assertEqual(saved["id"], "session_test_123")
        self.assertEqual(saved["title"], "Conversación de prueba")
        self.assertEqual(saved["messageCount"], 3)
        self.assertEqual(saved["profileId"], "deepseek")
        self.assertEqual(saved["reasoningEffort"], "high")
        self.assertEqual(saved["serverRun"], True)

        retrieved = zerochat.get_conversation("session_test_123")
        self.assertIsNotNone(retrieved)
        self.assertEqual(retrieved["id"], "session_test_123")
        self.assertEqual(retrieved["title"], "Conversación de prueba")

        # Una petición externa de conversations/save no puede fijar agent
        res_ext, err_ext, _ = zerochat.dispatch_conversations("zerochat/conversations/save", {
            "conversation": {"id": "conv_ext_no_agent", "title": "General", "agent": "suplantado"},
            "messages": [{"id": "u1", "role": "user", "content": "hola"}],
        })
        self.assertIsNone(err_ext)
        self.assertNotIn("agent", res_ext["conversation"])
        zerochat.delete_conversation("conv_ext_no_agent")
        self.assertEqual(retrieved["profileId"], "deepseek")
        self.assertEqual(retrieved["reasoningEffort"], "high")
        self.assertEqual(retrieved["serverRun"], True)
        with self.assertRaises(ValueError):
            zerochat.save_conversation({"id": "conv_bad_reasoning", "reasoningEffort": "turbo"}, messages)
        self.assertEqual(len(retrieved["history"]), 3)
        self.assertEqual(retrieved["history"][0]["id"], "system_root")
        self.assertEqual(retrieved["history"][1]["content"], "¿Cómo estás?")
        self.assertEqual(retrieved["history"][2]["tool_calls"], [{"id": "call_1", "name": "test"}])

        # Guardar una segunda conversación más reciente con el mismo id de mensaje inicial ('system_root')
        meta2 = {
            "id": "session_test_456",
            "title": "Otra charla sobre arquitectura",
            "createdAt": 1700000002000,
            "updatedAt": 1700000003000
        }
        zerochat.save_conversation(meta2, [
            {"id": "system_root", "role": "system", "content": "Otro sistema"},
            {"id": "msg_1", "role": "user", "content": "Hola"}
        ])
        self.assertEqual(len(zerochat.get_conversation("session_test_123")["history"]), 3)
        self.assertEqual(len(zerochat.get_conversation("session_test_456")["history"]), 2)

        listed = zerochat.list_conversations()
        self.assertEqual(len(listed), 2)
        self.assertEqual(listed[0]["id"], "session_test_456")  # Más reciente primero
        self.assertEqual(listed[1]["id"], "session_test_123")

        # Renombrar conversación
        self.assertTrue(zerochat.rename_conversation("session_test_123", "Título Renombrado"))
        renamed = zerochat.get_conversation("session_test_123")
        self.assertEqual(renamed["title"], "Título Renombrado")

        # Actualizar mensajes de una conversación existente con metadatos mínimos preserva profileId y serverRun
        new_messages = [
            {"id": "msg_1", "role": "user", "content": "¿Cómo estás?"},
            {"id": "msg_2", "role": "assistant", "content": "¡Bien!"},
            {"id": "msg_4", "role": "user", "content": "Genial."}
        ]
        updated = zerochat.save_conversation({"id": "session_test_123"}, new_messages)
        self.assertEqual(updated["messageCount"], 3)
        self.assertEqual(updated["title"], "Título Renombrado")
        self.assertEqual(updated["profileId"], "deepseek")
        self.assertEqual(updated["serverRun"], True)
        self.assertEqual(len(zerochat.get_conversation("session_test_123")["history"]), 3)

        # El proyecto se fija al crear la conversación (también en general) y no cambia al guardar desde otro proyecto
        self.assertNotIn("project", zerochat.save_conversation({"id": "session_test_123", "project": "/repo/a"}, new_messages))
        with_project = zerochat.save_conversation({"id": "session_proj_a", "project": "/repo/a"}, new_messages)
        self.assertEqual(with_project["project"], "/repo/a")
        moved = zerochat.save_conversation({"id": "session_proj_a", "project": "/repo/b"}, new_messages)
        self.assertEqual(moved["project"], "/repo/a")
        zerochat.delete_conversation("session_proj_a")
        with self.assertRaises(ValueError):
            zerochat.save_conversation({"id": "session_test_123", "project": ["/repo"]}, new_messages)

        # El agente solo se fija al crear la conversación: no se añade a una existente, ni cambia ni se quita después.
        self.assertNotIn("agent", zerochat.save_conversation({"id": "session_test_123", "agent": "informes.diario"}, new_messages))
        agent_conv = zerochat.save_conversation({"id": "session_agente", "agent": "informes.diario"}, new_messages)
        self.assertEqual(agent_conv["agent"], "informes.diario")
        self.assertEqual(zerochat.save_conversation({"id": "session_agente", "agent": "informes.semanal"}, new_messages)["agent"], "informes.diario")
        self.assertEqual(zerochat.save_conversation({"id": "session_agente"}, new_messages)["agent"], "informes.diario")
        self.assertEqual(next(c for c in zerochat.list_conversations() if c["id"] == "session_agente")["agent"], "informes.diario")
        # Formato <nombre> o <subconjunto>.<nombre> con tope en el borde exacto: MAX_AGENT_ID_LENGTH caracteres sí y uno más no.
        for at_limit in ("a." + "b" * (zerochat.MAX_AGENT_ID_LENGTH - 2), "b" * zerochat.MAX_AGENT_ID_LENGTH):
            self.assertEqual(zerochat.validate_agent_id(at_limit), at_limit)
            with self.assertRaisesRegex(ValueError, "agent debe ser"):
                zerochat.validate_agent_id(at_limit + "b")
        self.assertEqual(zerochat.validate_agent_id("informes"), "informes")
        for invalid in ("a.b.c", "Informes.diario", "informes.", ".diario", "inf ormes.d", "", 3):
            with self.assertRaisesRegex(ValueError, "agent debe ser"):
                zerochat.save_conversation({"id": "session_agente_mal", "agent": invalid}, new_messages)
        self.assertTrue(zerochat.delete_conversation("session_agente"))

        # Desactivar explícitamente serverRun lo actualiza sin borrar profileId
        toggled = zerochat.save_conversation({"id": "session_test_123", "serverRun": False}, new_messages)
        self.assertEqual(toggled["serverRun"], False)
        self.assertEqual(toggled["profileId"], "deepseek")

        # Borrar conversación y verificar borrado en cascada en la tabla messages
        with zerochat.open_storage() as conn:
            self.assertGreater(conn.execute("SELECT COUNT(*) FROM messages WHERE conversation_id = 'session_test_123';").fetchone()[0], 0)

        self.assertTrue(zerochat.delete_conversation("session_test_123"))
        self.assertIsNone(zerochat.get_conversation("session_test_123"))
        self.assertFalse(zerochat.delete_conversation("session_test_123"))

        with zerochat.open_storage() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM messages WHERE conversation_id = 'session_test_123';").fetchone()[0], 0)

        # Borrar todo
        self.assertEqual(len(zerochat.delete_conversations(None, False)), 1)
        self.assertEqual(len(zerochat.list_conversations()), 0)

    def test_validacion_bordes_conversaciones(self):
        max_title = "t" * zerochat.MAX_CONVERSATION_TITLE_LENGTH
        max_id = "i" * zerochat.MAX_CONVERSATION_ID_LENGTH

        saved_max = zerochat.save_conversation({"id": max_id, "title": max_title}, [])
        self.assertEqual(len(saved_max["id"]), zerochat.MAX_CONVERSATION_ID_LENGTH)
        self.assertEqual(len(saved_max["title"]), zerochat.MAX_CONVERSATION_TITLE_LENGTH)

        # Borde N+1 en título (257) e ID (129)
        with self.assertRaises(ValueError):
            zerochat.save_conversation({"id": "valid_id", "title": "t" * (zerochat.MAX_CONVERSATION_TITLE_LENGTH + 1)})

        with self.assertRaises(ValueError):
            zerochat.save_conversation({"id": "i" * (zerochat.MAX_CONVERSATION_ID_LENGTH + 1), "title": "Valido"})

        # ID vacío o no string
        for bad_id in ("", "   ", None):
            with self.subTest(bad_id=bad_id):
                with self.assertRaises(ValueError):
                    zerochat.save_conversation({"id": bad_id, "title": "Valido"})

        # Título vacío se conserva vacío como en IndexedDB
        saved_empty = zerochat.save_conversation({"id": "empty_title_id", "title": "   "})
        self.assertEqual(saved_empty["title"], "")

        # rename con N+1
        with self.assertRaises(ValueError):
            zerochat.rename_conversation("empty_title_id", "t" * (zerochat.MAX_CONVERSATION_TITLE_LENGTH + 1))

        # Inexistentes devuelven None/False sin lanzar excepción
        self.assertIsNone(zerochat.get_conversation("no_existe"))
        self.assertFalse(zerochat.rename_conversation("no_existe", "Nuevo"))
        self.assertFalse(zerochat.delete_conversation("no_existe"))

    def test_blobs_crud_deduplicacion_y_limites(self):
        import base64
        data1 = b"Hello, ZeroChat Blob Storage!"
        sha1 = zerochat.hashlib.sha256(data1).hexdigest()

        # put_blob calcula el hash SHA-256 y re-guardar mismos datos es idempotente
        saved1 = zerochat.put_blob(data1, mime_type="text/plain")
        self.assertEqual((saved1["id"], saved1["mime_type"], saved1["size"]), (sha1, "text/plain", len(data1)))
        self.assertEqual(zerochat.put_blob(data1, mime_type="text/plain", blob_id=sha1)["id"], sha1)

        # get_blob y has_blobs
        retrieved = zerochat.get_blob(sha1)
        self.assertEqual((retrieved["id"], retrieved["mime_type"], retrieved["size"], retrieved["data"]),
                         (sha1, "text/plain", len(data1), data1))
        fake_id = "0" * 64
        self.assertEqual(zerochat.has_blobs([sha1, fake_id]), {"existing": [sha1], "missing": [fake_id]})

        # Validaciones y borde exacto N y N+1 en MAX_BLOB_SIZE
        for bad_data, bad_id in ((b"", None), ("no es bytes", None), (b"datos", "invalido"),
                                 (b"datos", "1" * 63), (b"datos", "1" * 65), (b"datos", "a" * 64)):
            with self.subTest(bad_id=bad_id), self.assertRaises(ValueError):
                zerochat.put_blob(bad_data, blob_id=bad_id)

        data_limit = b"x" * zerochat.MAX_BLOB_SIZE
        with mock.patch("zerochat.open_storage") as mock_open:
            mock_open.return_value.__enter__.return_value = mock.MagicMock()
            self.assertEqual(zerochat.put_blob(data_limit)["size"], zerochat.MAX_BLOB_SIZE)

        class BigBytes(bytes):
            def __len__(self):
                return zerochat.MAX_BLOB_SIZE + 1

        with self.assertRaises(ValueError):
            zerochat.put_blob(BigBytes())
        with self.assertRaises(ValueError):
            zerochat.has_blobs(["f" * 64] * 1001)

        # RPC zerochat/blobs/*
        raw = b"png-binary-content-test"
        b64 = base64.b64encode(raw).decode("ascii")
        expected_id = zerochat.hashlib.sha256(raw).hexdigest()
        res, err, _ = zerochat.dispatch_local("zerochat/blobs/put", {"mimeType": "image/png", "data": f"data:image/png;base64,{b64}"}, zerochat.project_context())
        self.assertIsNone(err)
        self.assertEqual((res["id"], res["mimeType"], res["size"]), (expected_id, "image/png", len(raw)))
        res, err, _ = zerochat.dispatch_local("zerochat/blobs/get", {"id": expected_id}, zerochat.project_context())
        self.assertIsNone(err)
        self.assertEqual((res["blob"]["id"], res["blob"]["data"]), (expected_id, b64))
        res, err, _ = zerochat.dispatch_local("zerochat/blobs/has", {"ids": [expected_id, "0" * 64]}, zerochat.project_context())
        self.assertEqual((err, res["existing"], res["missing"]), (None, [expected_id], ["0" * 64]))
        self.assertEqual(zerochat.dispatch_local("zerochat/blobs/put", {}, zerochat.project_context())[1]["code"], -32602)

    def test_borrar_o_actualizar_conversaciones_borra_los_blobs_que_quedan_sin_referencia(self):
        def blob(data):
            return zerochat.put_blob(data, mime_type="image/png")["id"]

        def save(conv_id, blob_ids, project=None):
            meta = {"id": conv_id, "title": conv_id, **({"project": project} if project else {})}
            images = [{"blobId": blob_id, "mimeType": "image/png"} for blob_id in blob_ids]
            zerochat.save_conversation(meta, [{"id": "m1", "role": "user", "content": "x", "images": images}])

        own, shared, pending = blob(b"propia"), blob(b"compartida"), blob(b"subida sin guardar")
        save("conv_a", [own, shared])
        save("conv_b", [shared])
        # Al guardar quitando las imágenes de una conversación, desaparece el blob propio y se conserva el compartido.
        save("conv_a", [shared])
        self.assertIsNone(zerochat.get_blob(own))
        self.assertIsNotNone(zerochat.get_blob(shared))

        own2 = blob(b"propia-2")
        save("conv_a", [own2, shared])
        # Borrar una conversación borra el blob que solo ella usaba y conserva el compartido y el pendiente.
        self.assertTrue(zerochat.delete_conversation("conv_a"))
        self.assertIsNone(zerochat.get_blob(own2))
        self.assertIsNotNone(zerochat.get_blob(shared))
        self.assertIsNotNone(zerochat.get_blob(pending))

        project_blob = blob(b"del proyecto")
        save("conv_p", [project_blob, shared], project="/proj")
        self.assertEqual(zerochat.delete_conversations("/proj", False), ["conv_p"])
        self.assertIsNone(zerochat.get_blob(project_blob))
        self.assertIsNotNone(zerochat.get_blob(shared))

        save("conv_keep", [shared], project="/keep")
        self.assertEqual(zerochat.delete_conversations("", False), ["conv_b"])
        self.assertIsNotNone(zerochat.get_blob(shared))

        self.assertEqual(len(zerochat.delete_conversations(None, False)), 1)
        self.assertIsNone(zerochat.get_blob(shared))
        self.assertIsNotNone(zerochat.get_blob(pending))

    def test_conversations_revision_cambia_al_guardar_renombrar_y_borrar(self):
        rev0 = zerochat.conversations_revision()
        self.assertEqual(zerochat.live_state(zerochat.project_context())["conversations_rev"], rev0)
        zerochat.save_conversation({"id": "conv_rev_1", "title": "Primera", "updatedAt": 1000}, [{"id": "m1", "role": "user", "content": "hola"}])
        rev1 = zerochat.conversations_revision()
        self.assertGreater(int(rev1), int(rev0))
        self.assertTrue(zerochat.mark_conversation_server_run("conv_rev_1"))
        self.assertEqual(zerochat.get_conversation_updated_at("conv_rev_1"), 1000)
        rev_extra = zerochat.live_state(zerochat.project_context())["conversations_rev"]
        self.assertGreater(int(rev_extra), int(rev1))
        zerochat.rename_conversation("conv_rev_1", "Renombrada")
        rev2 = zerochat.conversations_revision()
        self.assertGreater(int(rev2), int(rev_extra))
        zerochat.delete_conversation("conv_rev_1")
        rev3 = zerochat.conversations_revision()
        self.assertGreater(int(rev3), int(rev2))

    def test_entorno_por_proyecto_sqlite_y_rpc(self):
        project_a = self.data_dir / "proj_a"
        project_b = self.data_dir / "proj_b"
        project_a.mkdir()
        project_b.mkdir()
        ctx_a = zerochat.SecurityContext(workspace_dir=project_a.resolve())
        ctx_b = zerochat.SecurityContext(workspace_dir=project_b.resolve())
        ctx_general = zerochat.SecurityContext(workspace_dir=zerochat.get_no_project_dir().resolve())

        # Proyecto nuevo devuelve valores base sin fila persistida en SQLite.
        initial_a, err, _ = zerochat.dispatch_local("initialize", {}, ctx_a)
        self.assertIsNone(err)
        self.assertEqual(initial_a["projectEnvironment"]["saved"], False)
        self.assertEqual(initial_a["projectEnvironment"]["browserConfig"], zerochat.BROWSER_CONFIG_DEFAULTS)
        self.assertEqual(initial_a["projectEnvironment"]["mcpServers"], [])
        self.assertIs(initial_a["projectEnvironment"]["projectMode"], True)

        # Parche parcial en proyecto A y en general quedan aislados; otro parche parcial conserva el resto.
        res_a, err, _ = zerochat.dispatch_local("zerochat/project/environment/set", {
            "enabledTools": {"search_web": False, "run_command": True},
            "mcpServers": [" mail ", "mail", "brave"],
            "browserConfig": {"mode": "user", "userBrowser": "msedge"},
            "projectMode": False,
        }, ctx_a)
        self.assertIsNone(err)
        env_a = res_a["projectEnvironment"]
        self.assertTrue(env_a["saved"])
        self.assertEqual(env_a["enabledTools"], {"search_web": False, "run_command": True})
        self.assertEqual(env_a["mcpServers"], ["mail", "brave"])
        self.assertEqual(env_a["browserConfig"], {**zerochat.BROWSER_CONFIG_DEFAULTS, "mode": "user", "userBrowser": "msedge"})
        self.assertIs(env_a["projectMode"], False)
        self.assertEqual(res_a["projectContext"]["status"], "missing")

        # Actualizar solo browserConfig conserva enabledTools, mcpServers y projectMode de A.
        updated_a, err, _ = zerochat.dispatch_local("zerochat/project/environment/set", {"browserConfig": {"engine": "firefox"}}, ctx_a)
        self.assertIsNone(err)
        self.assertEqual(updated_a["projectEnvironment"]["mcpServers"], ["mail", "brave"])
        self.assertEqual(updated_a["projectEnvironment"]["browserConfig"]["engine"], "firefox")
        self.assertIs(updated_a["projectEnvironment"]["projectMode"], False)

        # general usa su propia fila (get_no_project_dir) sin mezclarse con A ni B.
        _, err, _ = zerochat.dispatch_local("zerochat/project/environment/set", {"mcpServers": ["github"]}, ctx_general)
        self.assertIsNone(err)
        init_general, err, _ = zerochat.dispatch_local("initialize", {}, ctx_general)
        self.assertIsNone(err)
        self.assertEqual(init_general["projectEnvironment"]["mcpServers"], ["github"])

        # zerochat/project/set_directory entrega el entorno del nuevo proyecto (B vacío, A guardado).
        switched_b, err, _ = zerochat.dispatch_local("zerochat/project/set_directory", {"path": str(project_b)}, ctx_a)
        self.assertIsNone(err)
        self.assertEqual(switched_b["projectEnvironment"]["saved"], False)
        self.assertIs(switched_b["projectEnvironment"]["projectMode"], True)
        switched_a, err, _ = zerochat.dispatch_local("zerochat/project/set_directory", {"path": str(project_a)}, ctx_b)
        self.assertIsNone(err)
        self.assertEqual(switched_a["projectEnvironment"]["browserConfig"]["engine"], "firefox")
        self.assertEqual(switched_a["projectEnvironment"]["mcpServers"], ["mail", "brave"])
        self.assertIs(switched_a["projectEnvironment"]["projectMode"], False)
        _, err, _ = zerochat.dispatch_local("zerochat/project/environment/set", {"projectMode": "yes"}, ctx_b)
        self.assertEqual(err["code"], -32602)

        # Topes en el borde exacto N / N+1 y rechazo de entradas inválidas.
        max_servers = [f"srv_{i}" for i in range(zerochat.MAX_PROJECT_MCP_SERVERS)]
        _, err, _ = zerochat.dispatch_local("zerochat/project/environment/set", {"mcpServers": max_servers}, ctx_b)
        self.assertIsNone(err)
        _, err, _ = zerochat.dispatch_local("zerochat/project/environment/set", {"mcpServers": [*max_servers, "extra"]}, ctx_b)
        self.assertEqual(err["code"], -32602)

        max_tools = {f"tool_{i}": True for i in range(zerochat.MAX_PROJECT_ENABLED_TOOLS)}
        _, err, _ = zerochat.dispatch_local("zerochat/project/environment/set", {"enabledTools": max_tools}, ctx_b)
        self.assertIsNone(err)
        _, err, _ = zerochat.dispatch_local("zerochat/project/environment/set", {"enabledTools": {**max_tools, "tool_extra": False}}, ctx_b)
        self.assertEqual(err["code"], -32602)

        max_id = "t" * zerochat.MAX_PROJECT_TOOL_ID_LENGTH
        _, err, _ = zerochat.dispatch_local("zerochat/project/environment/set", {"enabledTools": {max_id: True}, "mcpServers": [max_id]}, ctx_b)
        self.assertIsNone(err)
        _, err, _ = zerochat.dispatch_local("zerochat/project/environment/set", {"enabledTools": {max_id + "x": True}}, ctx_b)
        self.assertEqual(err["code"], -32602)
        _, err, _ = zerochat.dispatch_local("zerochat/project/environment/set", {"mcpServers": [max_id + "x"]}, ctx_b)
        self.assertEqual(err["code"], -32602)

        max_cats = {f"cat_{i}": "names" for i in range(zerochat.MAX_PROJECT_SKILL_CATALOGS)}
        res_cats, err, _ = zerochat.dispatch_local("zerochat/project/environment/set", {"skillCatalogLevels": max_cats}, ctx_b)
        self.assertIsNone(err)
        self.assertEqual(res_cats["projectEnvironment"]["skillCatalogLevels"], max_cats)
        _, err, _ = zerochat.dispatch_local("zerochat/project/environment/set", {"skillCatalogLevels": {**max_cats, "cat_extra": "hidden"}}, ctx_b)
        self.assertEqual(err["code"], -32602)

        for invalid in (
            {"unknownField": 1},
            {"browser": "playwright"},
            {"browserConfig": {"engine": "opera"}},
            {"enabledTools": {"bad": "yes"}},
            {"mcpServers": ["ok", ""]},
            {"skillCatalogLevels": ["active"]},
            {"skillCatalogLevels": {"hermes": "invalid"}},
            {"skillCatalogLevels": {"../escape": "hidden"}},
            {"skillCatalogLevels": {".hidden": "active"}},
        ):
            _, err, _ = zerochat.dispatch_local("zerochat/project/environment/set", invalid, ctx_b)
            self.assertEqual(err["code"], -32602, invalid)

        # JSON corrupto en SQLite falla explícitamente sin devolver valores por defecto.
        with zerochat.open_storage() as conn:
            conn.execute("UPDATE project_environments SET config_json = '{corrupt' WHERE project_key = ?;", (ctx_a.key,))
            conn.commit()
        with self.assertRaisesRegex(RuntimeError, "corrupto"):
            zerochat.get_project_environment(ctx_a.key)


class AgentPurgeTest(unittest.TestCase):
    def setUp(self):
        use_data_dir(self)
        self.now = 1_800_000_000_000

    def add(self, conv_id, age_ms, agent="informes.diario", status="completed", controller=False):
        """Conversación con su fila de runs (status None: sin ella) y la última grabación hace age_ms."""
        zerochat.save_conversation({"id": conv_id, "agent": agent}, [{"id": f"{conv_id}_u", "role": "user", "content": "x"}])
        with zerochat.open_storage() as conn:
            conn.execute("UPDATE conversations SET updated_at = ?, extra_json = json_set(extra_json, '$.launch', json(?)) WHERE id = ?;",
                         (self.now - age_ms, '{"controller": %s}' % str(controller).lower(), conv_id))
            conn.commit()
        if status:
            zerochat.upsert_run_state({"conversation_id": conv_id, "run_id": "r", "pid": None, "pid_start": None, "started_at": 1,
                                       "updated_at": 1, "status": status, "step_text": "", "pending": None, "error": None})

    def remaining(self):
        return {conv["id"] for conv in zerochat.list_conversations()}

    def test_plazos_por_estado_y_tipo(self):
        ok, other = zerochat.AGENT_PURGE_COMPLETED_MS, zerochat.AGENT_PURGE_OTHER_MS
        self.add("ok_old", ok + 1)
        self.add("ok_edge", ok)
        self.add("err_mid", ok + 1, status="error")
        self.add("err_old", other + 1, status="error")
        self.add("err_edge", other, status="error")
        self.add("ctrl_mid", ok + 1, controller=True)
        self.add("ctrl_old", other + 1, controller=True)
        self.add("norun_old", other + 1, status=None)
        self.add("running_old", other + 1, status="running")
        self.add("waiting_old", other + 1, status="needs_input")
        zerochat.save_conversation({"id": "chat_old"}, [{"id": "chat_u", "role": "user", "content": "x"}])
        with zerochat.open_storage() as conn:
            conn.execute("UPDATE conversations SET updated_at = 1 WHERE id = 'chat_old';")
            conn.commit()

        with unittest.mock.patch.object(zerochat.time, "time", return_value=self.now / 1000):
            purged = zerochat.purge_agent_conversations()

        self.assertEqual(set(purged), {"ok_old", "err_old", "ctrl_old", "norun_old"})
        self.assertEqual(self.remaining(), {"ok_edge", "err_mid", "err_edge", "ctrl_mid", "running_old", "waiting_old", "chat_old"})
        # Sus filas de runs se van con ellas.
        runs = {run["conversation_id"] for run in zerochat.list_run_states()}
        self.assertEqual(runs, {"ok_edge", "err_mid", "err_edge", "ctrl_mid", "running_old", "waiting_old"})

    def test_solo_una_vez_al_dia(self):
        self.add("ok_old", zerochat.AGENT_PURGE_COMPLETED_MS + 1)
        with unittest.mock.patch.object(zerochat.time, "time", return_value=self.now / 1000):
            self.assertEqual(zerochat.purge_agent_conversations(), ["ok_old"])
            self.add("ok_old2", zerochat.AGENT_PURGE_COMPLETED_MS + 1)
            self.assertEqual(zerochat.purge_agent_conversations(), [])
        self.assertEqual(self.remaining(), {"ok_old2"})
        with unittest.mock.patch.object(zerochat.time, "time", return_value=self.now / 1000 + 24 * 3600):
            self.assertEqual(zerochat.purge_agent_conversations(), ["ok_old2"])


class ConversationTrafficRpcTest(unittest.TestCase):
    def setUp(self):
        use_data_dir(self)

    def test_conditional_get_search_y_conversations_rev(self):
        saved, err, _ = zerochat.dispatch_conversations("zerochat/conversations/save", {
            "conversation": {"id": "c1", "title": "Informe Anual", "updatedAt": 1000},
            "messages": [{"id": "m1", "role": "user", "content": "Texto con acento: canción"}],
        })
        self.assertIsNone(err)
        self.assertEqual(saved["conversationsRev"], zerochat.conversations_revision())

        # knownUpdatedAt coincidente devuelve unchanged sin leer mensajes.
        unchanged, err, _ = zerochat.dispatch_conversations("zerochat/conversations/get", {"id": "c1", "knownUpdatedAt": 1000})
        self.assertIsNone(err)
        self.assertEqual(unchanged, {"unchanged": True, "updatedAt": 1000})

        # knownUpdatedAt distinto devuelve la conversación completa.
        fetched, err, _ = zerochat.dispatch_conversations("zerochat/conversations/get", {"id": "c1", "knownUpdatedAt": 999})
        self.assertIsNone(err)
        self.assertEqual(len(fetched["conversation"]["history"]), 1)

        # Búsqueda por título y por contenido (insensible a mayúsculas con Unicode).
        by_title, err, _ = zerochat.dispatch_conversations("zerochat/conversations/search", {"query": "anual"})
        self.assertIsNone(err)
        self.assertEqual(by_title["ids"], ["c1"])
        by_body, err, _ = zerochat.dispatch_conversations("zerochat/conversations/search", {"query": "CANCIÓN"})
        self.assertIsNone(err)
        self.assertEqual(by_body["ids"], ["c1"])

        # rename y delete devuelven la nueva conversationsRev.
        renamed, err, _ = zerochat.dispatch_conversations("zerochat/conversations/rename", {"id": "c1", "title": "Nuevo"})
        self.assertIsNone(err)
        self.assertEqual(renamed["conversationsRev"], zerochat.conversations_revision())
        deleted, err, _ = zerochat.dispatch_conversations("zerochat/conversations/delete", {"id": "c1"})
        self.assertIsNone(err)
        self.assertEqual(deleted["conversationsRev"], zerochat.conversations_revision())

    def test_guardado_y_lectura_incremental_con_fallback_seguro(self):
        # 1. Guardado inicial de 2 mensajes.
        res1, err, _ = zerochat.dispatch_conversations("zerochat/conversations/save", {
            "conversation": {"id": "inc_1", "title": "Chat largo", "updatedAt": 1000},
            "messages": [
                {"id": "m1", "role": "user", "content": "uno"},
                {"id": "m2", "role": "assistant", "content": "dos"},
            ],
        })
        self.assertIsNone(err)
        self.assertEqual(res1["conversation"]["messageCount"], 2)

        # 2. Guardado incremental añade el tercer mensaje verificando prevMessageId.
        res2, err, _ = zerochat.dispatch_conversations("zerochat/conversations/append", {
            "conversation": {"id": "inc_1", "title": "Chat largo", "updatedAt": 2000},
            "messages": [{"id": "m3", "role": "user", "content": "tres"}],
            "appendFrom": 2,
            "prevMessageId": "m2",
        })
        self.assertIsNone(err)
        self.assertNotIn("fullSaveRequired", res2)
        self.assertEqual(res2["conversation"]["messageCount"], 3)

        # 3. Si prevMessageId o appendFrom no coinciden, pide guardado completo sin tocar SQLite.
        mismatch, err, _ = zerochat.dispatch_conversations("zerochat/conversations/append", {
            "conversation": {"id": "inc_1", "title": "Chat largo", "updatedAt": 3000},
            "messages": [{"id": "m4", "role": "assistant", "content": "cuatro"}],
            "appendFrom": 3,
            "prevMessageId": "otro_id",
        })
        self.assertIsNone(err)
        self.assertEqual(mismatch, {"fullSaveRequired": True})

        # 4. Lectura incremental con afterPosition=2 y expectedPrevId=m2 devuelve solo m3.
        inc_get, err, _ = zerochat.dispatch_conversations("zerochat/conversations/get", {
            "id": "inc_1", "afterPosition": 2, "expectedPrevId": "m2",
        })
        self.assertIsNone(err)
        self.assertTrue(inc_get["conversation"]["incremental"])
        self.assertEqual(inc_get["conversation"]["afterPosition"], 2)
        self.assertEqual([m["id"] for m in inc_get["conversation"]["history"]], ["m3"])

        # 5. Con expectedPrevId distinto hace fallback a la conversación completa.
        full_get, err, _ = zerochat.dispatch_conversations("zerochat/conversations/get", {
            "id": "inc_1", "afterPosition": 2, "expectedPrevId": "desfasado",
        })
        self.assertIsNone(err)
        self.assertNotIn("incremental", full_get["conversation"])
        self.assertEqual([m["id"] for m in full_get["conversation"]["history"]], ["m1", "m2", "m3"])

    def test_consultas_ligeras_de_cabecera_turno_y_ultimo_mensaje_sin_cargar_historial(self):
        zerochat.save_general_profile({"name": "P1", "settings": {"apiUrl": "http://localhost:1/v1", "model": "m"}})
        self.assertIsNone(zerochat.get_conversation_header("no_existe"))
        self.assertFalse(zerochat.conversation_has_continuable_turn("no_existe"))
        self.assertIsNone(zerochat.get_conversation_last_message("no_existe"))

        zerochat.save_conversation({"id": "c_vacia", "title": "Vacía", "profileId": "profile:P1"}, [])
        self.assertEqual(zerochat.get_conversation_header("c_vacia")["messageCount"], 0)
        self.assertFalse(zerochat.conversation_has_continuable_turn("c_vacia"))
        self.assertIsNone(zerochat.get_conversation_last_message("c_vacia"))

        zerochat.save_conversation({"id": "c_sys", "title": "Solo sistema"}, [
            {"id": "s1", "role": "system", "content": "x"},
            {"id": "a1", "role": "assistant", "content": "y"},
        ])
        self.assertFalse(zerochat.conversation_has_continuable_turn("c_sys"))
        self.assertEqual(zerochat.get_conversation_last_message("c_sys")["id"], "a1")

        zerochat.save_conversation({"id": "c_tool", "title": "Con tool", "profileId": "profile:P1"}, [
            {"id": "a1", "role": "assistant", "content": "hola"},
            {"id": "t1", "role": "tool", "content": "ok"},
            {"id": "u1", "role": "user", "content": "sigue", "extraFlag": True},
        ])
        header = zerochat.get_conversation_header("c_tool")
        self.assertNotIn("history", header)
        self.assertEqual((header["id"], header["messageCount"], header["profileId"]), ("c_tool", 3, "profile:P1"))
        self.assertTrue(zerochat.conversation_has_continuable_turn("c_tool"))
        last = zerochat.get_conversation_last_message("c_tool")
        self.assertEqual((last["id"], last["role"], last["extraFlag"]), ("u1", "user", True))

        # Las rutas de arranque y respaldo no deben cargar el historial completo.
        with mock.patch.object(zerochat, "get_conversation", side_effect=AssertionError("lectura completa innecesaria")):
            conv_id, conv, profile_name, _ = zerochat._run_target({"conversation_id": "c_tool"})
            self.assertEqual((conv_id, conv["id"], profile_name), ("c_tool", "c_tool", "P1"))
            parser = zerochat.build_parser()
            args = parser.parse_args(["--conversation", "c_tool"])
            session = zerochat.run_session_from_args(parser, args)
            self.assertEqual(session.conversation_id, "c_tool")
            zerochat._apply_conversation_project(parser, session)
            zerochat.save_general_profile({"name": "P2", "settings": {"apiUrl": "http://localhost:2/v1", "model": "m2"}})
            fb_session = zerochat.RunSession(prompt="original", profile="P1", fallback_profile="P2",
                                             conversation_id="c_tool")
            fb_session.error = "down"
            fb_session.error_kind = zerochat.RUN_ERROR_MODEL_UNAVAILABLE
            self.assertTrue(zerochat.take_fallback(fb_session))
            self.assertIsNone(fb_session.prompt)
