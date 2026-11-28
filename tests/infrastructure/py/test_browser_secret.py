"""Pruebas de browser_fill_secret para rellenar campos en Playwright MCP sin exponer secretos."""

import json
import unittest
from unittest.mock import patch

from backend import use_data_dir, zerochat


class BrowserFillSecretTest(unittest.TestCase):
    def setUp(self):
        self.data_dir = use_data_dir(self)
        self.proj_dir = self.data_dir / "bancos"
        self.proj_dir.mkdir(parents=True)
        self.ctx = zerochat.SecurityContext(self.proj_dir.resolve())
        zerochat.save_project_secret(self.ctx.key, "BANK_PIN", "4072")

    def test_rellena_input_via_browser_type_y_nunca_expone_el_secreto(self):
        calls = []

        def fake_call(public_name, args):
            calls.append((public_name, args))
            return {"content": [{"type": "text", "text": "typed"}], "isError": False}

        with patch.object(zerochat.GLOBAL_MCP_MANAGER, "call", side_effect=fake_call):
            raw = zerochat.browser_fill_secret(
                secret="BANK_PIN",
                ref="e12",
                element="Clave",
                submit=True,
                ctx=self.ctx,
            )
        self.assertNotIn("4072", raw)
        data = json.loads(raw)
        self.assertEqual(data, {"success": True, "secret": "BANK_PIN"})
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1], {"element": "Clave", "target": "e12", "text": "4072", "submit": True})

        # Ni un error de Playwright ni una excepción reflejan texto crudo ni el secreto
        with patch.object(zerochat.GLOBAL_MCP_MANAGER, "call", return_value={"isError": True, "content": [{"type": "text", "text": 'locator.type("4072") failed'}]}):
            raw_input_err = zerochat.browser_fill_secret(secret="BANK_PIN", ref="e1", ctx=self.ctx)
        self.assertNotIn("4072", raw_input_err)
        self.assertNotIn("locator.type", raw_input_err)

        with patch.object(zerochat.GLOBAL_MCP_MANAGER, "call", side_effect=RuntimeError("fallo con 4072 en texto")):
            raw_exc = zerochat.browser_fill_secret(secret="BANK_PIN", ref="e1", ctx=self.ctx)
        self.assertNotIn("4072", raw_exc)
        self.assertNotIn("fallo con", raw_exc)

    def test_comparte_browser_lease_con_playwright(self):
        zerochat.BROWSER_LEASES._holders.clear()
        self.addCleanup(zerochat.BROWSER_LEASES._holders.clear)
        self.assertTrue(zerochat.BROWSER_LEASES.acquire(zerochat.PLAYWRIGHT_SERVER_ID, "conv_a"))
        for name, args in (
            ("browser_fill_secret", {"secret": "BANK_PIN", "ref": "e1"}),
            ("browser_session", {"name": "kutxabank"}),
        ):
            res, err, _ = zerochat.execute_tool("local", name, args, self.ctx, "conv_b")
            self.assertIsNone(err)
            self.assertTrue(res["isError"], name)

    def test_browser_session_aisla_por_proyecto_y_motor_valida_nombre_permisos_tope_y_run_file(self):
        import os
        import stat

        zerochat.set_active_browser_session(None, None)
        self.addCleanup(zerochat.set_active_browser_session, None, None)

        services_root = self.data_dir / "services"
        other_proj = self.data_dir / "otro_proj"
        other_proj.mkdir()
        other_ctx = zerochat.SecurityContext(other_proj.resolve())
        own_cfg = {**zerochat.BROWSER_CONFIG_DEFAULTS, "mode": "own", "engine": "chromium"}

        with patch.object(zerochat.GLOBAL_MCP_MANAGER, "services_root", services_root), \
             patch.object(zerochat.GLOBAL_MCP_MANAGER, "restart_if_running", return_value=(True, None)) as restart_mock, \
             patch.object(zerochat, "load_browser_config", return_value=own_cfg):
            # Nombres inválidos (path traversal, puntos, largo) se rechazan antes de tocar Playwright
            for bad in ("../etc", "a/b", "a.json", "x" * 65):
                self.assertFalse(json.loads(zerochat.browser_session(bad, ctx=self.ctx))["success"], bad)
            restart_mock.assert_not_called()
            self.assertIsNone(zerochat.active_browser_session())

            # Seleccionar sesión nombrada: crea carpeta privada 0700, fija estado y reinicia Playwright
            res = json.loads(zerochat.browser_session("whatsapp", ctx=self.ctx))
            self.assertEqual(res, {"success": True, "session": "whatsapp", "ready": True})
            self.assertEqual(zerochat.active_browser_session(), (self.ctx.key, "whatsapp"))
            session_dir = zerochat.browser_session_dir(self.ctx.key, "chromium", "whatsapp", services_root=services_root)
            self.assertTrue(session_dir.is_dir())
            if os.name != "nt":
                self.assertEqual(stat.S_IMODE(session_dir.stat().st_mode), 0o700)
                self.assertEqual(stat.S_IMODE(session_dir.parent.stat().st_mode), 0o700)

            # playwright_launch_args usa --user-data-dir en lugar de --isolated y separa por proyecto y motor
            args_named = zerochat.playwright_launch_args(own_cfg, None, zerochat.active_browser_session())
            self.assertNotIn("--isolated", args_named)
            self.assertIn(f"--user-data-dir={zerochat.browser_session_dir(self.ctx.key, 'chromium', 'whatsapp')}", args_named)
            self.assertNotEqual(
                zerochat.browser_session_dir(self.ctx.key, "chromium", "whatsapp", services_root=services_root),
                zerochat.browser_session_dir(other_ctx.key, "chromium", "whatsapp", services_root=services_root),
            )
            self.assertNotEqual(
                zerochat.browser_session_dir(self.ctx.key, "chromium", "whatsapp", services_root=services_root),
                zerochat.browser_session_dir(self.ctx.key, "firefox", "whatsapp", services_root=services_root),
            )

            # Pedir la misma sesión no reinicia de nuevo
            restart_mock.reset_mock()
            same = json.loads(zerochat.browser_session("whatsapp", ctx=self.ctx))
            self.assertEqual(same, {"success": True, "session": "whatsapp", "ready": True})
            restart_mock.assert_not_called()

            # Volver a modo aislado (sin nombre) limpia la sesión activa y reinicia
            cleared = json.loads(zerochat.browser_session(None, ctx=self.ctx))
            self.assertEqual(cleared, {"success": True, "session": None, "ready": True})
            self.assertIsNone(zerochat.active_browser_session())
            self.assertIn("--isolated", zerochat.playwright_launch_args(own_cfg, None, None))

            # Tope por proyecto N / N+1 (reutilizar una existente sigue permitido)
            limit = zerochat.MAX_BROWSER_SESSIONS_PER_PROJECT
            for i in range(limit - 1):
                self.assertTrue(json.loads(zerochat.browser_session(f"s_{i}", ctx=self.ctx))["success"])
            self.assertTrue(json.loads(zerochat.browser_session("whatsapp", ctx=self.ctx))["success"])
            over = json.loads(zerochat.browser_session("extra_over", ctx=self.ctx))
            self.assertFalse(over["success"])
            self.assertIn(str(limit), over["error"])

            # Al pasar el navegador a otra conversación, _reset_browser limpia la sesión nombrada y reinicia
            restart_mock.reset_mock()
            zerochat._reset_browser(zerochat.PLAYWRIGHT_SERVER_ID)
            self.assertIsNone(zerochat.active_browser_session())
            restart_mock.assert_called_once_with(zerochat.PLAYWRIGHT_SERVER_ID)

        # En modo «Tu navegador» (extensión), no aplica ni reinicia
        user_cfg = {**zerochat.BROWSER_CONFIG_DEFAULTS, "mode": "user", "userBrowser": "chrome"}
        with patch.object(zerochat.GLOBAL_MCP_MANAGER, "restart_if_running") as restart_mock, \
             patch.object(zerochat, "load_browser_config", return_value=user_cfg):
            user_res = json.loads(zerochat.browser_session("whatsapp", ctx=self.ctx))
            self.assertTrue(user_res["success"])
            self.assertEqual(user_res["mode"], "user")
            self.assertIsNone(user_res["session"])
            restart_mock.assert_not_called()

        # run-file: browserSession se valida, se conserva al formatear y rechaza nombres inválidos
        parsed = zerochat.parse_run_request(b"---\nagent: wa\nbrowserSession: whatsapp\n---\n<!-- prompt -->\nhola\n")
        self.assertEqual(parsed["browserSession"], "whatsapp")
        reparsed = zerochat.parse_run_request(zerochat.format_run_request(parsed).encode("utf-8"))
        self.assertEqual(reparsed["browserSession"], "whatsapp")
        with self.assertRaises(ValueError):
            zerochat.parse_run_request(b"---\nagent: wa\nbrowserSession: ../bad\n---\n<!-- prompt -->\nhola\n")

    def test_restart_if_running_mantiene_herramientas_visibles_durante_reinicio_en_caliente(self):
        services_root = self.data_dir / "services"
        svc_dir = services_root / "playwright"
        svc_dir.mkdir(parents=True)
        (svc_dir / "service.json").write_text(json.dumps({
            "schemaVersion": 1,
            "id": "playwright",
            "version": "1.2.2",
            "launch": {"executable": "node", "args": ["cli.js"]},
        }), encoding="utf-8")
        manager = zerochat.McpServiceManager(services_root=services_root)
        manager.services = manager._load_services()
        prev_tools = [{"name": "browser_click", "description": "click"}]
        observed_during_start = {}
        lifecycle_events = []

        class FakeClient:
            def __init__(self, alive=True, tools=None, on_start=None):
                self._alive = alive
                self.tools = list(tools or [])
                self.process = None
                self.oauth_url = None
                self._on_start = on_start

            def running(self):
                return self._alive

            def request(self, method, params, timeout=None):
                lifecycle_events.append((method, params.get("name")))
                return {"content": [], "isError": False}

            def stop(self):
                lifecycle_events.append(("stop",))
                self._alive = False

            def start(self, _timeout):
                if self._on_start:
                    self._on_start()
                self._alive = True
                self.tools = list(prev_tools)

        manager.records["playwright"] = zerochat.McpServiceRecord(phase="running", client=FakeClient(alive=True, tools=prev_tools))
        rev_before = manager._state_rev

        def inspect_mid_restart():
            servers = {s["id"]: s for s in manager.list_servers()}
            observed_during_start["status"] = servers["playwright"]["status"]
            observed_during_start["toolCount"] = servers["playwright"]["toolCount"]
            observed_during_start["tools"] = [t["name"] for t in manager.tools()]
            observed_during_start["rev"] = manager._state_rev

        own_cfg = {**zerochat.BROWSER_CONFIG_DEFAULTS, "mode": "own", "engine": "chromium"}
        with patch.object(zerochat, "load_browser_config", return_value=own_cfg), \
             patch.object(zerochat, "StdioMcpClient", side_effect=lambda *a, **kw: FakeClient(alive=False, on_start=inspect_mid_restart)):
            restarted, err = manager.restart_if_running("playwright")
            manager.close()

        self.assertTrue(restarted)
        self.assertIsNone(err)
        self.assertEqual(observed_during_start["status"], "running")
        self.assertEqual(observed_during_start["toolCount"], 1)
        self.assertEqual(observed_during_start["tools"], ["playwright_browser_click"])
        self.assertEqual(observed_during_start["rev"], rev_before)
        self.assertIsNone(manager.records["playwright"].restarting_tools)
        # Tanto en restart como en close se llama a browser_close antes de stop en modo propio
        self.assertEqual(lifecycle_events, [("tools/call", "browser_close"), ("stop",), ("tools/call", "browser_close"), ("stop",)])


if __name__ == "__main__":
    unittest.main()
