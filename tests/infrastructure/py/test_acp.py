import json
import os
import sys
import tempfile
import threading
import unittest
import unittest.mock
from pathlib import Path
from backend import use_data_dir, use_project, zerochat

# Un agente ACP de mentira: guarda en FAKE_ACP_LOG lo que recibe y, según FAKE_ACP_MODE, pide permiso para un comando,
# se queda esperando una cancelación o rechaza session/load.
FAKE_AGENT = r'''
import json, os, sys, threading
log = open(os.environ["FAKE_ACP_LOG"], "a")
mode = os.environ.get("FAKE_ACP_MODE", "")
out_lock = threading.Lock()
def send(msg):
    with out_lock:
        sys.stdout.write(json.dumps(msg) + "\n"); sys.stdout.flush()
def update(session, body):
    send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": session, "update": body}})
answers, cancelled = {}, threading.Event()
def prompt(msg):
    session = msg["params"]["sessionId"]
    if mode == "hang":
        cancelled.wait(10)
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "cancelled"}}); return
    call = {"sessionUpdate": "tool_call", "toolCallId": "t1", "name": "run_command", "kind": "execute", "title": "ls",
            "status": "pending", "rawInput": {"CommandLine": "ls"}}
    update(session, call)
    send({"jsonrpc": "2.0", "id": "perm", "method": "session/request_permission", "params": {"sessionId": session, "toolCall": call,
          "options": [{"optionId": "allow", "name": "Allow", "kind": "allow_once"}, {"optionId": "deny", "name": "Deny", "kind": "reject_once"}]}})
    reply = answers.setdefault("perm", threading.Event()); reply.wait(10)
    chosen = answers.get("perm_value", {}).get("outcome", {}).get("optionId")
    update(session, {"sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed" if chosen == "allow" else "failed"})
    update(session, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hecho " if chosen == "allow" else "denegado "}})
    update(session, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "fin"}})
    send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn",
          "usage": {"inputTokens": 10, "outputTokens": 4, "cachedReadTokens": 90, "thoughtTokens": 2, "totalTokens": 106}}})
for line in sys.stdin:
    msg = json.loads(line)
    log.write(json.dumps({"method": msg.get("method"), "params": msg.get("params"), "env": [k for k in os.environ if k.startswith(("SSH_", "ZEROCHAT_"))]}) + "\n"); log.flush()
    method = msg.get("method")
    if method is None and msg.get("id") == "perm":
        answers["perm_value"] = msg.get("result") or {}; answers.setdefault("perm", threading.Event()).set()
    elif method == "initialize":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1, "agentCapabilities": {"loadSession": True}}})
    elif method == "session/new":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": "sess-new"}})
    elif method == "session/load":
        if mode == "noload":
            send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32602, "message": "unknown session"}})
        else:
            update(msg["params"]["sessionId"], {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "HISTORIAL "}})
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {}})
    elif method == "session/set_model":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {}})
    elif method == "session/prompt":
        threading.Thread(target=prompt, args=(msg,), daemon=True).start()
    elif method == "session/cancel":
        cancelled.set()
'''


class AcpClientTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        (self.dir / "agent.py").write_text(FAKE_AGENT, encoding="utf-8")
        self.log = self.dir / "log.jsonl"
        self.command = [sys.executable, str(self.dir / "agent.py")]

    def env(self, **extra):
        return {**os.environ, "FAKE_ACP_LOG": str(self.log), **extra}

    def received(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def test_un_turno_completo_con_permiso_concedido_reune_respuesta_pasos_y_consumo(self):
        steps, asked = [], []

        def permission(tool_call):
            asked.append(tool_call["rawInput"]["CommandLine"])
            return "allow"

        turn = zerochat.run_acp_turn(self.command, "Haz ls", cwd=str(self.dir), model="claude-sonnet-5-5-low",
                                     on_permission=permission, on_step=steps.append, env=self.env())
        self.assertEqual((turn.text, turn.stop_reason, turn.session_id, turn.tool_calls), ("hecho fin", "end_turn", "sess-new", 1))
        self.assertEqual(turn.usage, {"model_calls": 1, "prompt_tokens": 100, "completion_tokens": 4, "cached_tokens": 90,
                                      "reasoning_tokens": 2, "estimated": False})
        self.assertEqual(asked, ["ls"])
        self.assertEqual([step["sessionUpdate"] for step in steps][:2], ["tool_call", "tool_call_update"])
        methods = [item["method"] for item in self.received() if item["method"]]
        self.assertEqual(methods, ["initialize", "session/new", "session/set_model", "session/prompt"])
        self.assertEqual(self.received()[2]["params"]["modelId"], "claude-sonnet-5-5-low")
        self.assertEqual(self.received()[3]["params"]["prompt"], [{"type": "text", "text": "Haz ls"}])

    def test_sin_manejador_o_con_un_fallo_al_decidir_el_permiso_se_deniega(self):
        denied = zerochat.run_acp_turn(self.command, "x", cwd=str(self.dir), env=self.env())
        self.assertEqual(denied.text, "denegado fin")

        def broken(tool_call):
            raise RuntimeError("boom")

        failed = zerochat.run_acp_turn(self.command, "x", cwd=str(self.dir), on_permission=broken, env=self.env())
        self.assertEqual(failed.text, "denegado fin")

    def test_continuar_recarga_la_sesion_sin_contar_su_historial_y_si_no_existe_abre_otra(self):
        resumed = zerochat.run_acp_turn(self.command, "x", cwd=str(self.dir), session_id="sess-old",
                                        on_permission=lambda call: "allow", env=self.env())
        self.assertEqual((resumed.session_id, resumed.text), ("sess-old", "hecho fin"))
        self.assertIn("session/load", [item["method"] for item in self.received()])
        self.log.write_text("")
        fallback = zerochat.run_acp_turn(self.command, "x", cwd=str(self.dir), session_id="sess-old",
                                         on_permission=lambda call: "allow", env=self.env(FAKE_ACP_MODE="noload"))
        self.assertEqual(fallback.session_id, "sess-new")
        self.assertIn("session/new", [item["method"] for item in self.received()])

    def test_el_plazo_o_la_cancelacion_envian_session_cancel_y_devuelven_cancelled(self):
        timed_out = zerochat.run_acp_turn(self.command, "x", cwd=str(self.dir), timeout=0.5, env=self.env(FAKE_ACP_MODE="hang"))
        self.assertEqual(timed_out.stop_reason, "cancelled")
        self.assertIn("session/cancel", [item["method"] for item in self.received()])
        stop = threading.Event()
        threading.Timer(0.5, stop.set).start()
        cancelled = zerochat.run_acp_turn(self.command, "x", cwd=str(self.dir), cancel=stop, env=self.env(FAKE_ACP_MODE="hang"))
        self.assertEqual(cancelled.stop_reason, "cancelled")

    def test_un_ejecutable_inexistente_es_un_error_del_agente(self):
        with self.assertRaises(zerochat.AcpError):
            zerochat.run_acp_turn([str(self.dir / "no-existe")], "x", cwd=str(self.dir), env=self.env())

    def test_el_entorno_del_agente_no_hereda_ssh_ni_zerochat(self):
        env = zerochat.acp_environment({"PATH": "/bin", "SSH_CONNECTION": "x", "SSH_TTY": "y", "ZEROCHAT_RUN_ID": "z", "HOME": "/h"})
        self.assertEqual(env, {"PATH": "/bin", "HOME": "/h"})
        zerochat.run_acp_turn(self.command, "x", cwd=str(self.dir), env=zerochat.acp_environment(self.env(SSH_CONNECTION="1", ZEROCHAT_RUN_ID="2")))
        self.assertEqual(self.received()[0]["env"], [])

    def test_los_ajustes_propios_de_agy_piden_permiso_y_el_comando_los_usa(self):
        home = self.dir / "home"
        command = zerochat.agy_command("agy", home)
        self.assertEqual(command, ["agy", "acp", "--stdio", "--cli_dir_name", "zerochat-acp"])
        settings = json.loads((home / ".gemini" / "zerochat-acp" / "settings.json").read_text())
        self.assertEqual((settings["toolPermission"], settings["permissions"]["allow"]), ("request-review", []))
        (home / ".gemini" / "zerochat-acp" / "settings.json").write_text("{}")
        zerochat.agy_command("agy", home)
        self.assertEqual(json.loads((home / ".gemini" / "zerochat-acp" / "settings.json").read_text()), settings)


class AgyModelsTest(unittest.TestCase):
    def test_los_modelos_de_agy_se_leen_de_su_listado_ignorando_el_aviso(self):
        output = "Fetching available models...\nclaude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)\ngemini-4-neon-high\tGemini 4 Neon (High)\n"
        self.assertEqual(zerochat.parse_agy_models(output), [
            {"id": "claude-sonnet-5-5-low", "name": "Claude Sonnet 5.5 (Low)"}, {"id": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)"}])
        self.assertEqual(zerochat.parse_agy_models("Error: not logged in\n"), [])

    @unittest.skipIf(os.name == "nt", "El agy de la prueba es un script POSIX")
    def test_list_agy_models_y_su_rpc_usan_el_ejecutable_y_dan_error_si_falla(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        fake = Path(folder.name) / "agy"
        fake.write_text("#!/bin/sh\necho 'Fetching available models...'\nprintf 'claude-sonnet-5-5-low\\tClaude Sonnet 5.5 (Low)\\n'\n")
        fake.chmod(0o755)
        self.assertEqual(zerochat.list_agy_models(str(fake)), [{"id": "claude-sonnet-5-5-low", "name": "Claude Sonnet 5.5 (Low)"}])
        broken = Path(folder.name) / "broken"
        broken.write_text("#!/bin/sh\necho 'not logged in' >&2\nexit 1\n")
        broken.chmod(0o755)
        with self.assertRaises(zerochat.AcpError) as raised:
            zerochat.list_agy_models(str(broken))
        self.assertIn("not logged in", str(raised.exception))
        with self.assertRaises(zerochat.AcpError):
            zerochat.list_agy_models(str(Path(folder.name) / "no-existe"))
        with unittest.mock.patch.object(zerochat, "list_agy_models", return_value=[{"id": "m", "name": "M"}]):
            self.assertEqual(zerochat.LOCAL_METHODS["zerochat/agy/models"]({}, None)[0], {"models": [{"id": "m", "name": "M"}]})
        with unittest.mock.patch.object(zerochat, "list_agy_models", side_effect=zerochat.AcpError("agy models failed")):
            self.assertIn("agy models failed", zerochat.LOCAL_METHODS["zerochat/agy/models"]({}, None)[1]["message"])


class AcpPermissionTest(unittest.TestCase):
    def setUp(self):
        use_data_dir(self)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.ctx = use_project(self, Path(folder.name).resolve())

    def test_las_llamadas_de_acp_se_traducen_a_las_herramientas_de_zerochat(self):
        self.assertEqual(zerochat.acp_tool({"kind": "execute", "rawInput": {"CommandLine": "rm -f x"}}), ("run_command", {"command": "rm -f x"}))
        self.assertEqual(zerochat.acp_tool({"kind": "execute", "title": "ls"}), ("run_command", {"command": "ls"}))
        self.assertEqual(zerochat.acp_tool({"kind": "edit", "rawInput": {"Path": "/a/b.txt"}}), ("write_file", {"path": "/a/b.txt"}))
        self.assertEqual(zerochat.acp_tool({"kind": "edit", "locations": [{"path": "/c"}]}), ("write_file", {"path": "/c"}))
        self.assertEqual(zerochat.acp_tool({"kind": "read", "rawInput": {"path": "/d"}}), ("read_file", {"path": "/d"}))
        self.assertEqual(zerochat.acp_tool({"kind": "other", "name": "zc_ping"}), ("zc_ping", {}))

    def test_se_decide_con_las_reglas_del_proyecto_y_lo_que_no_deciden_se_pregunta(self):
        inside = str(self.ctx.workspace_dir / "a.txt")
        outside = str(Path(tempfile.gettempdir()) / "otro" / "a.txt")
        write = lambda path: {"kind": "edit", "rawInput": {"Path": path}}
        asked = []

        def ask(tool, args, decision):
            asked.append((tool, args))
            return "allow"

        # Un comando que las reglas del proyecto no cubren se pregunta; sin quien pregunte, se deniega.
        self.assertEqual(zerochat.decide_acp_permission({"kind": "execute", "rawInput": {"CommandLine": "curl http://x"}}, self.ctx), "deny")
        self.assertEqual(zerochat.decide_acp_permission({"kind": "execute", "rawInput": {"CommandLine": "curl http://x"}}, self.ctx, ask), "allow")
        self.assertEqual(asked, [("run_command", {"command": "curl http://x"})])
        # Una ruta fuera del proyecto sin permiso también se pregunta, y la respuesta negativa la deniega.
        asked.clear()
        self.assertEqual(zerochat.decide_acp_permission(write(outside), self.ctx, lambda *args: "deny"), "deny")
        # Con una regla de directorio que lo permite no se pregunta.
        zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": [f"RW:{self.ctx.workspace_dir}/**"]}, self.ctx)
        self.assertEqual(zerochat.decide_acp_permission(write(inside), self.ctx, ask), "allow")
        self.assertEqual(asked, [])
