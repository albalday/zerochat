import dataclasses
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import unittest.mock
from pathlib import Path
from backend import use_data_dir, use_project, zerochat, use_patch


def patch_cli_models(api_type, list_models):
    """Sustituye `list_models` del adaptador CLI `api_type` (la entrada de CLI_ADAPTERS) durante una prueba."""
    adapter = dataclasses.replace(zerochat.CLI_ADAPTERS[api_type], list_models=list_models)
    return unittest.mock.patch.dict(zerochat.CLI_ADAPTERS, {api_type: adapter})


# Un agente ACP de mentira: guarda en FAKE_ACP_LOG lo que recibe y, según FAKE_ACP_MODE, pide permiso para un comando,
# se queda esperando una cancelación o rechaza session/load. Los modos cp* imitan a Copilot: no nombra las herramientas
# MCP (título del permiso <herramienta>; el del tool_call, la descripción del modelo) y da su salida en rawOutput.content.
FAKE_AGENT = r'''
import io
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
    if mode == "cancel":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "cancelled"}}); return
    if mode == "hang":
        cancelled.wait(10)
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "cancelled"}}); return
    if mode == "stuck":
        threading.Event().wait(10); return
    if mode == "crash":
        update(session, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "a medias"}})
        os._exit(1)
    if mode in ("zcwait", "zcchart", "zcask", "cpchart", "cpask"):
        # Una herramienta del servidor MCP de ZeroChat: agy la llama call_mcp_tool (servidor, herramienta y argumentos en
        # rawInput) y da su salida en rawOutput.
        copilot = mode.startswith("cp")
        if mode == "zcwait":
            name, raw, output = (
                "mcp_zerochat_run_command", {"command": "sudo curl http://x", "toolSummary": "c"},
                json.dumps({"awaitingApproval": True, "toolName": "run_command", "serverId": "", "arguments": {"command": "sudo curl http://x"},
                            "ruleOffer": None, "details": "fuera"}),
            )
        elif mode in ("zcask", "cpask"):
            name, raw, output = (
                "mcp_zerochat_ask_user", {"question": "¿Qué plan?", "options": [{"label": "A"}, {"label": "B"}]},
                json.dumps({"askUser": True, "status": "shown_to_user", "question": "¿Qué plan?",
                            "options": [{"label": "A"}, {"label": "B"}],
                            "note": "The user's answer will arrive as the next user message. Do not answer for them."}),
            )
        else:
            name, raw, output = (
                "mcp_zerochat_render_chart", {"type": "pie", "title": "T", "labels": ["a"], "datasets": [{"data": [1]}], "toolSummary": "g"},
                json.dumps({"success": True, "type": "pie", "title": "T"}),
            )
        tool = name.removeprefix("mcp_zerochat_")
        call = {"sessionUpdate": "tool_call", "toolCallId": "z1", "name": "call_mcp_tool", "kind": "execute",
                "title": "MCP Tool " + tool, "status": "pending",
                "rawInput": {"Arguments": raw, "ServerName": "zerochat", "ToolName": tool}}
        asked = call
        if copilot:
            call = {"sessionUpdate": "tool_call", "toolCallId": "z1", "kind": "other", "title": "Lo que describe el modelo",
                    "status": "pending", "rawInput": raw}
            asked = call | {"title": tool}
            output = {"content": output}
        update(session, call)
        send({"jsonrpc": "2.0", "id": "perm", "method": "session/request_permission", "params": {"sessionId": session, "toolCall": asked,
              "options": [{"optionId": "allow", "name": "Allow", "kind": "allow_once"}, {"optionId": "deny", "name": "Deny", "kind": "reject_once"}]}})
        answers.setdefault("perm", threading.Event()).wait(10)
        if answers.get("perm_value", {}).get("outcome", {}).get("optionId") == "allow":
            update(session, {"sessionUpdate": "tool_call_update", "toolCallId": "z1", "status": "completed", "rawOutput": output})
        cancelled.wait(1 if mode in ("zcwait", "zcask", "cpask") else 0)
        if mode not in ("zcask", "cpask"):
            update(session, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "listo"}})
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "cancelled" if cancelled.is_set() else "end_turn"}}); return
    command = os.environ.get("FAKE_ACP_CMD", "ls")
    call = {"sessionUpdate": "tool_call", "toolCallId": "t1", "name": "run_command", "kind": "execute", "title": command,
            "status": "pending", "rawInput": {"CommandLine": command}}
    asked = call
    if mode == "cppath":
        paths = os.environ["FAKE_ACP_PATHS"]
        call = {**call, "rawInput": {"command": command}}
        asked = {"toolCallId": "t1", "kind": "read", "title": f"Path permission needed: {paths}",
                 "rawInput": {"path": paths}}
    update(session, call)
    send({"jsonrpc": "2.0", "id": "perm", "method": "session/request_permission", "params": {"sessionId": session, "toolCall": asked,
          "options": [{"optionId": "allow", "name": "Allow", "kind": "allow_once"}, {"optionId": "deny", "name": "Deny", "kind": "reject_once"}]}})
    reply = answers.setdefault("perm", threading.Event()); reply.wait(10)
    chosen = answers.get("perm_value", {}).get("outcome", {}).get("optionId")
    update(session, {"sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed" if chosen == "allow" else "failed",
                     "rawOutput": {"output": "a.txt" if chosen == "allow" else ""}})
    update(session, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hecho " if chosen == "allow" else "denegado "}})
    update(session, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "fin"}})
    update(session, {"sessionUpdate": "usage_update", "used": 1500, "size": 200000})
    send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn",
          "usage": {"inputTokens": 10, "outputTokens": 4, "cachedReadTokens": 90, "cachedWriteTokens": 7, "thoughtTokens": 2, "totalTokens": 106}}})
for line in sys.stdin:
    msg = json.loads(line)
    home = os.environ.get("COPILOT_HOME")
    copilot_config = open(os.path.join(home, "config.json")).read() if home and os.path.exists(os.path.join(home, "config.json")) else None
    log.write(json.dumps({"method": msg.get("method"), "params": msg.get("params"), "argv": sys.argv[1:], "copilotConfig": copilot_config,
                          "env": [k for k in os.environ if k.startswith(("SSH_", "ZEROCHAT_"))]}) + "\n"); log.flush()
    method = msg.get("method")
    if method is None and msg.get("id") == "perm":
        answers["perm_value"] = msg.get("result") or {}; answers.setdefault("perm", threading.Event()).set()
    elif method == "initialize":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1, "agentCapabilities": {"loadSession": True}}})
    elif method == "session/new":
        models = {"models": {"availableModels": [{"modelId": "auto", "name": "Auto"}, {"modelId": "auto", "name": "Auto"},
                                                 {"modelId": "gpt-6", "name": "GPT-6"}], "currentModelId": "auto"}} if mode == "models" else {}
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": "sess-new", **models}})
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


def agy_turn(command, task, **fields):
    """Un turno de run_acp_turn como lo hace agy (su entorno y su forma de resolver el modelo), con lo que la prueba no
    fija sin valor: sin modelo, sesión, preámbulo, plazo ni manejadores."""
    request = zerochat.CliTurnRequest(**{
        "task": task, "cwd": "", "model": None, "reasoning": None, "reasoning_explicit": False, "session_id": None,
        "preamble": None, "instructions": "", "project_rules": False, "timeout": None, "cancel": None,
        "on_permission": None, "on_step": None, "mcp_servers": [], **fields})
    return zerochat.run_acp_turn(command, request, env=zerochat.acp_environment(),
                                 resolve_model=zerochat.resolve_agy_turn_model)


class AcpClientTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        (self.dir / "agent.py").write_text(FAKE_AGENT, encoding="utf-8")
        self.log = self.dir / "log.jsonl"
        self.command = [sys.executable, str(self.dir / "agent.py")]
        use_patch(self, unittest.mock.patch.dict(os.environ, {"FAKE_ACP_LOG": str(self.log)}))

    def received(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def test_un_turno_completo_con_permiso_concedido_reune_respuesta_pasos_y_consumo(self):
        steps, asked = [], []

        def permission(tool_call):
            asked.append(tool_call["rawInput"]["CommandLine"])
            return "allow"

        turn = agy_turn(self.command, "Haz ls", cwd=str(self.dir), model="claude-sonnet-5-5-low",
                                     on_permission=permission, on_step=steps.append)
        self.assertEqual((turn.text, turn.stop_reason, turn.session_id), ("hecho fin", "end_turn", "sess-new"))
        self.assertEqual(turn.steps, [{"id": "t1", "name": "run_command", "kind": "execute", "title": "ls",
                                       "rawInput": {"CommandLine": "ls"}, "status": "completed", "output": "a.txt"}])
        self.assertEqual(turn.usage, {"model_calls": 0, "prompt_tokens": 100, "completion_tokens": 4, "cached_tokens": 90,
                                      "reasoning_tokens": 2, "estimated": False}, "ACP no dice cuántas llamadas hubo: 0")
        self.assertEqual((turn.context_used, turn.context_size, turn.cache_write_tokens), (1500, 200000, 7))
        self.assertGreater(turn.seconds, 0)
        self.assertEqual(asked, ["ls"])
        self.assertEqual([step["sessionUpdate"] for step in steps],
                         ["tool_call", "tool_call_update", "agent_message_chunk", "agent_message_chunk"],
                         "on_step recibe llamadas, cambios y fragmentos de texto")
        methods = [item["method"] for item in self.received() if item["method"]]
        self.assertEqual(methods, ["initialize", "session/new", "session/set_model", "session/prompt"])
        self.assertEqual(self.received()[2]["params"]["modelId"], "claude-sonnet-5-5-low")
        self.assertEqual(self.received()[3]["params"]["prompt"], [{"type": "text", "text": "Haz ls"}])

    def test_sin_manejador_o_con_un_fallo_al_decidir_el_permiso_se_deniega(self):
        denied = agy_turn(self.command, "x", cwd=str(self.dir))
        self.assertEqual(denied.text, "denegado fin")

        def broken(tool_call):
            raise RuntimeError("boom")

        failed = agy_turn(self.command, "x", cwd=str(self.dir), on_permission=broken)
        self.assertEqual(failed.text, "denegado fin")

    def prompts(self):
        return [item["params"]["prompt"][0]["text"] for item in self.received() if item["method"] == "session/prompt"]

    def test_continuar_recarga_la_sesion_sin_su_historial_ni_el_manual_y_si_no_existe_abre_otra_con_el(self):
        resumed = agy_turn(self.command, "x", cwd=str(self.dir), session_id="sess-old",
                                        preamble=lambda loaded: "" if loaded else "Manual", on_permission=lambda call: "allow")
        self.assertEqual((resumed.session_id, resumed.text), ("sess-old", "hecho fin"))
        self.assertIn("session/load", [item["method"] for item in self.received()])
        self.assertEqual(self.prompts(), ["x"], "Una sesión recargada ya tiene el manual")
        self.log.write_text("")
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "noload"}):
            fallback = agy_turn(self.command, "x", cwd=str(self.dir), session_id="sess-old",
                                             preamble=lambda loaded: "" if loaded else "Manual", on_permission=lambda call: "allow")
        self.assertEqual(fallback.session_id, "sess-new")
        self.assertIn("session/new", [item["method"] for item in self.received()])
        self.assertEqual(self.prompts(), ["Manual\n\n---\n\nx"], "Si la sesión ya no existe, la nueva recibe el manual")

    def test_el_plazo_o_la_cancelacion_envian_session_cancel_y_devuelven_cancelled(self):
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "hang"}):
            timed_out = agy_turn(self.command, "x", cwd=str(self.dir), timeout=0.05)
        self.assertEqual(timed_out.stop_reason, "cancelled")
        self.assertIn("session/cancel", [item["method"] for item in self.received()])
        stop = threading.Event()
        threading.Timer(0.05, stop.set).start()
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "hang"}):
            cancelled = agy_turn(self.command, "x", cwd=str(self.dir), cancel=stop)
        self.assertEqual(cancelled.stop_reason, "cancelled")
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "stuck"}), \
                unittest.mock.patch.object(zerochat, "ACP_CANCEL_GRACE_SECONDS", 0.05):
            stuck = agy_turn(self.command, "x", cwd=str(self.dir), timeout=0.05)
        self.assertEqual(stuck.stop_reason, "cancelled")

    def test_una_parada_mata_a_los_agentes_en_marcha_aunque_vivan_en_su_propia_sesion(self):
        client = zerochat.AcpClient(self.command, str(self.dir), dict(os.environ), lambda update: None, lambda method, params: None)
        client.start()
        self.addCleanup(client.close)
        zerochat.kill_active_agents()
        self.assertIsNotNone(client.proc.wait(timeout=5))

    def test_un_ejecutable_inexistente_es_un_error_del_agente(self):
        with self.assertRaises(zerochat.AcpError):
            agy_turn([str(self.dir / "no-existe")], "x", cwd=str(self.dir))
        n = zerochat.ACP_STDERR_MAX_CHARS
        script = "import sys; sys.stderr.write(sys.argv[1]); sys.exit(1)"
        with self.assertRaises(zerochat.AcpError) as exact:
            agy_turn([sys.executable, "-c", script, "e" * n], "x", cwd=str(self.dir))
        self.assertIn("e" * n, str(exact.exception))
        self.assertNotIn("[…]", str(exact.exception))
        with self.assertRaises(zerochat.AcpError) as over:
            agy_turn([sys.executable, "-c", script, "e" * (n + 1)], "x", cwd=str(self.dir))
        self.assertIn("e" * n + " […]", str(over.exception))

    def test_el_entorno_del_agente_no_hereda_ssh_ni_zerochat(self):
        with unittest.mock.patch.dict(os.environ, {"PATH": "/bin", "SSH_CONNECTION": "x", "SSH_TTY": "y",
                                                  "ZEROCHAT_RUN_ID": "z", "HOME": "/h"}, clear=True):
            self.assertEqual(zerochat.acp_environment(), {"PATH": "/bin", "HOME": "/h"})
        with unittest.mock.patch.dict(os.environ, {"SSH_CONNECTION": "1", "ZEROCHAT_RUN_ID": "2"}):
            agy_turn(self.command, "x", cwd=str(self.dir))
        self.assertEqual(self.received()[0]["env"], [])

    def test_los_ajustes_propios_de_agy_piden_permiso_y_el_comando_los_usa(self):
        home = self.dir / "home"
        with unittest.mock.patch.object(Path, "home", return_value=home):
            command = zerochat.agy_command()
            self.assertEqual(command, [zerochat.cli_executable("agy"), "acp", "--stdio", "--cli_dir_name", "zerochat-acp"])
            settings = json.loads((home / ".gemini" / "zerochat-acp" / "settings.json").read_text())
            self.assertEqual((settings["toolPermission"], settings["permissions"]["allow"]), ("request-review", []))
            (home / ".gemini" / "zerochat-acp" / "settings.json").write_text("{}")
            zerochat.agy_command()
            self.assertEqual(json.loads((home / ".gemini" / "zerochat-acp" / "settings.json").read_text()), settings)
            self.assertEqual([item.name for item in (home / ".gemini" / "zerochat-acp").iterdir()], ["settings.json"])
        blocked = self.dir / "blocked-home"
        blocked.write_text("")
        with unittest.mock.patch.object(Path, "home", return_value=blocked), self.assertRaises(zerochat.AcpError) as failed:
            zerochat.agy_command()
        self.assertIn("could not be written", str(failed.exception))

    def test_el_cliente_escribe_sin_parar_a_sus_lectores_y_responde_a_una_peticion_que_falla(self):
        # El agente vuelca stderr antes de leer: si la escritura de una petición grande tuviera tomado el cerrojo del
        # lector de stderr, ninguno de los dos avanzaría.
        script = ("import sys, json\n"
                  "sys.stderr.write(('e' * 99 + '\\n') * 10000); sys.stderr.flush()\n"
                  "request = json.loads(sys.stdin.readline())\n"
                  "print(json.dumps({'jsonrpc': '2.0', 'id': 7, 'method': 'boom', 'params': {}}), flush=True)\n"
                  "answer = json.loads(sys.stdin.readline())\n"
                  "print(json.dumps({'jsonrpc': '2.0', 'id': request['id'], 'result': {'answer': answer}}), flush=True)\n")

        def failing(method, params):
            raise RuntimeError("falla al atender")
        client = zerochat.AcpClient([sys.executable, "-c", script], str(self.dir), dict(os.environ), None, failing)
        client.start()
        self.addCleanup(client.close)
        result = client.request("big", {"data": "a" * 200000}, timeout=10)
        self.assertEqual(result["answer"]["id"], 7)
        self.assertEqual(result["answer"]["error"], {"code": zerochat.ACP_INTERNAL_ERROR, "message": "falla al atender"})

    def test_topes_de_consumo_y_salida_de_pasos_en_el_borde(self):
        n_usage = zerochat.RUN_USAGE_MAX
        self.assertEqual(zerochat._usage({"inputTokens": n_usage, "outputTokens": n_usage + 1})["prompt_tokens"], n_usage)
        self.assertEqual(zerochat._usage({"inputTokens": n_usage, "cachedReadTokens": 1})["prompt_tokens"], n_usage)
        self.assertEqual(zerochat._usage({"inputTokens": 0, "outputTokens": n_usage + 1})["completion_tokens"], n_usage)
        self.assertEqual(zerochat.cap_usage_count({"cachedWriteTokens": n_usage + 1}, "cachedWriteTokens"), n_usage)
        n_step = zerochat.ACP_STEP_OUTPUT_MAX
        self.assertEqual(len(zerochat._step_output({"rawOutput": "o" * n_step})), n_step)
        self.assertEqual(len(zerochat._step_output({"rawOutput": "o" * (n_step + 1)})), n_step)


class AcpRunTest(unittest.TestCase):
    """run_acp: el turno de una ejecución con un perfil agy-cli, con el agente falso en lugar de agy."""

    def setUp(self):
        use_data_dir(self)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        (self.dir / "agent.py").write_text(FAKE_AGENT, encoding="utf-8")
        self.log = self.dir / "log.jsonl"
        (self.dir / "proj").mkdir()
        self.ctx = use_project(self, self.dir / "proj")
        env = {"FAKE_ACP_LOG": str(self.log), "FAKE_ACP_CMD": "sudo curl http://x"}
        use_patch(self, unittest.mock.patch.dict(os.environ, env))
        use_patch(self, unittest.mock.patch.object(zerochat, "agy_command", return_value=[sys.executable, str(self.dir / "agent.py")]))

    def session(self, conversation_id=None, new_id="session_acp_1", **options):
        data = {"id": "profile:Agy", "settings": {"apiType": "agy-cli", "apiUrl": "agy-cli://local", "model": "claude-sonnet-5-5-low"}}
        return zerochat.RunSession(profile="Agy", profile_data=data, conversation_id=conversation_id,
                                   new_conversation_id=None if conversation_id else new_id, **options)

    @unittest.skipIf(os.name == "nt", "Usa ejecutables POSIX de prueba")
    def test_comandos_cli_preservan_argumento_carpeta_salida_y_sesion(self):
        cli_dir = self.dir / "bin"
        cli_dir.mkdir()
        task = """/usage ' " ; $(touch injected) `touch injected`  """
        script = (
            f"#!{sys.executable}\n"
            "import json, os, sys\n"
            "print(json.dumps([os.getcwd(), sys.argv[1:]]), flush=True)\n"
            "print('stderr <output>', file=sys.stderr)\n"
            "sys.exit(2)\n"
        )
        with unittest.mock.patch.dict(os.environ, {
            zerochat.ZEROCHAT_RUN_CHAT_ENV: "1",
            "PATH": str(cli_dir) + os.pathsep + os.environ.get("PATH", ""),
        }):
            for cli, mode in (("agy", ["-p"]), ("codex", ["exec", "--skip-git-repo-check"]),
                              ("claude", ["-p"]), ("copilot", ["-p"])):
                with self.subTest(cli=cli):
                    executable = cli_dir / cli
                    executable.write_text(script, encoding="utf-8")
                    executable.chmod(0o700)
                    conversation_id = f"session_{cli}_slash"
                    zerochat.save_conversation({"id": conversation_id}, [
                        {"id": "u1", "role": "user", "content": task, "cliCommand": True}])
                    previous = {"session": f"{cli}-existing", "seen": 0}
                    zerochat.set_conversation_acp(conversation_id, previous)
                    run = zerochat.RunSession(conversation_id=conversation_id, profile_data={
                        "id": f"profile:{cli}", "settings": {"apiType": f"{cli}-cli"}})
                    zerochat.run_acp(run)
                    self.assertEqual(run.status, "completed")
                    output = zerochat.get_conversation(conversation_id)["history"][-1]
                    self.assertTrue(output["cliCommand"])
                    line, errors = output["content"].split("\n", 1)
                    self.assertEqual(json.loads(line), [str(self.ctx.workspace_dir), [*mode, task]])
                    self.assertEqual(errors, "stderr <output>\n")
                    self.assertFalse((self.ctx.workspace_dir / "injected").exists())
                    self.assertEqual(zerochat.get_conversation_acp(conversation_id), previous)
                    self.assertEqual(zerochat.history_transcript(reversed(zerochat.get_conversation(conversation_id)["history"])), "")

            zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": ["R:./**"]}, self.ctx)
            zerochat.save_conversation({"id": "session_slash_denied"}, [
                {"id": "u1", "role": "user", "content": "/usage", "cliCommand": True}])
            denied = self.session(conversation_id="session_slash_denied")
            with unittest.mock.patch.object(zerochat.JOBS, "start", side_effect=AssertionError("permission bypass")):
                zerochat.run_acp(denied)
            self.assertIn("blocked by project permissions", denied.result["text"])

    def test_el_perfil_agy_cli_se_reconoce_por_su_tipo(self):
        zerochat.save_general_profile({"name": "Agy", "settings": {"apiType": "agy-cli", "apiUrl": "agy-cli://local"}})
        zerochat.save_general_profile({"name": "Otro", "settings": {"apiType": "openai"}})
        self.assertEqual((zerochat.profile_uses_cli("Agy"), zerochat.profile_uses_cli("Otro"), zerochat.profile_uses_cli("nada"),
                          zerochat.profile_uses_cli(None)), (True, False, False, False))
        self.assertTrue(zerochat.is_cli_run(self.session()))
        self.assertFalse(zerochat.is_cli_run(zerochat.RunSession(profile="Otro", profile_data={"settings": {"apiType": "openai"}})))

    def test_un_turno_permitido_guarda_la_conversacion_el_consumo_y_la_sesion(self):
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_CMD": "ls"}):
            session = self.session(prompt="Haz ls", system_data_prompt="Manual", agent="informes.linea", launch={"profile": "Agy"})
            zerochat.run_acp(session)
        self.assertEqual((session.status, session.result), ("completed", {"text": "hecho fin"}))
        self.assertEqual(session.usage["prompt_tokens"], 100)
        conv = zerochat.get_conversation("session_acp_1")
        self.assertEqual([m["role"] for m in conv["history"]], ["user", "assistant"])
        self.assertEqual((conv["history"][0]["content"], conv["history"][1]["content"]), ("Haz ls", "hecho fin"))
        stats = conv["history"][1]["stats"]
        self.assertEqual({key: stats[key] for key in ("agentTurn", "promptTokens", "completionTokens", "cachedTokens",
                                                      "cacheCreationTokens", "reasoningTokens", "contextTokens", "contextLimit")},
                         {"agentTurn": True, "promptTokens": 100, "completionTokens": 4, "cachedTokens": 90,
                          "cacheCreationTokens": 7, "reasoningTokens": 2, "contextTokens": 1500, "contextLimit": 200000})
        self.assertTrue(session.step_text.startswith("▸ ls"), f"step_text en vivo inesperado: {session.step_text!r}")
        self.assertEqual((conv["agent"], conv["profileId"]), ("informes.linea", "profile:Agy"))
        self.assertEqual(zerochat.get_conversation_acp("session_acp_1"), {"session": "sess-new", "seen": 2})
        prompts = [item["params"]["prompt"][0]["text"] for item in self.log_items() if item["method"] == "session/prompt"]
        self.assertEqual(prompts, ["\n\n---\n\n".join((zerochat.DEFAULT_FORMAT_PROMPT, "Manual", zerochat.AGY_ASK_USER_NOTE, "Haz ls"))])
        self.assertEqual([item["params"]["modelId"] for item in self.log_items() if item["method"] == "session/set_model"], ["claude-sonnet-5-5-low"])

    def test_un_agente_nuevo_ya_figura_en_el_historial_al_empezar_su_primer_turno(self):
        session = self.session(prompt="Primera tarea", agent="informes.linea", launch={"profile": "Agy"})
        adapter = zerochat.CLI_ADAPTERS[zerochat.AGY_CLI_TYPE]

        def assert_visible(_request):
            header, = zerochat.list_conversations()
            self.assertEqual((header["id"], header["agent"]), ("session_acp_1", "informes.linea"))
            history = zerochat.get_conversation(header["id"])["history"]
            self.assertEqual([(m["role"], m["content"]) for m in history], [("user", "Primera tarea")])
            raise zerochat.AcpError("Execution interrupted")

        updated = dataclasses.replace(adapter, run_turn=assert_visible)
        with unittest.mock.patch.dict(zerochat.CLI_ADAPTERS, {zerochat.AGY_CLI_TYPE: updated}):
            zerochat.run_acp(session)
        self.assertEqual(session.error, "Execution interrupted")

    def log_items(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def test_un_permiso_que_las_reglas_no_deciden_pausa_la_ejecucion_con_la_tarjeta_de_aprobacion(self):
        session = self.session(prompt="Descarga x")
        zerochat.run_acp(session)
        self.assertEqual((session.status, session.pending), ("needs_input", {"kind": "tool_approval", "text": "run_command"}))
        history = zerochat.get_conversation("session_acp_1")["history"]
        self.assertEqual([m["role"] for m in history], ["user", "assistant", "tool"])
        call = history[1]["tool_calls"][0]
        self.assertEqual((call["function"]["name"], json.loads(call["function"]["arguments"])), ("run_command", {"command": "sudo curl http://x"}))
        result = json.loads(history[2]["content"])
        self.assertEqual((result["awaitingApproval"], history[2]["tool_call_id"], result["arguments"]), (True, call["id"], {"command": "sudo curl http://x"}))
        self.assertEqual(zerochat.get_conversation_acp("session_acp_1")["pending"], {"tool": "run_command", "args": {"command": "sudo curl http://x"}})

    def stripped_history(self):
        """Lo que la interfaz deja al aprobar: la conversación sin el paso pausado."""
        conv = zerochat.get_conversation("session_acp_1")
        zerochat.save_conversation({"id": "session_acp_1", "title": conv["title"]}, conv["history"][:1])

    def test_al_reanudar_con_la_llamada_aprobada_se_ejecuta_en_la_misma_sesion_y_sin_pendiente(self):
        zerochat.run_acp(self.session(prompt="Descarga x"))
        self.stripped_history()
        security = {"tool_decision": {"toolName": "run_command", "args": {"command": "sudo curl http://x"}, "decision": "allow_once"}}
        resumed = self.session(conversation_id="session_acp_1", tool_security=security)
        zerochat.run_acp(resumed)
        self.assertEqual((resumed.status, resumed.result), ("completed", {"text": "hecho fin"}))
        self.assertEqual([m["role"] for m in zerochat.get_conversation("session_acp_1")["history"]], ["user", "assistant"])
        self.assertEqual(zerochat.get_conversation_acp("session_acp_1"), {"session": "sess-new", "seen": 2})
        loads = [item for item in self.log_items() if item["method"] == "session/load"]
        self.assertEqual(loads[0]["params"]["sessionId"], "sess-new")
        prompt = [item for item in self.log_items() if item["method"] == "session/prompt"][-1]["params"]["prompt"][0]["text"]
        self.assertIn("The user approved this action: run_command sudo curl http://x", prompt)

    def test_al_reanudar_pending_con_sesion_perdida_conserva_la_peticion_en_el_resumen(self):
        zerochat.run_acp(self.session(prompt="Descarga x"))
        self.stripped_history()
        security = {"tool_decision": {"toolName": "run_command", "args": {"command": "sudo curl http://x"}, "decision": "allow_once"}}
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "noload"}):
            resumed = self.session(conversation_id="session_acp_1", tool_security=security)
            zerochat.run_acp(resumed)
        self.assertEqual(resumed.status, "completed")
        prompt = self.prompts()[-1]
        self.assertIn("User: Descarga x", prompt)
        self.assertIn("The user approved this action: run_command sudo curl http://x", prompt)

    def test_al_reanudar_sin_aprobacion_el_agente_sabe_que_se_denego_y_la_llamada_sigue_sin_permiso(self):
        zerochat.run_acp(self.session(prompt="Descarga x"))
        self.stripped_history()
        resumed = self.session(conversation_id="session_acp_1")
        zerochat.run_acp(resumed)
        prompt = [item for item in self.log_items() if item["method"] == "session/prompt"][-1]["params"]["prompt"][0]["text"]
        self.assertIn("The user denied this action: run_command sudo curl http://x", prompt)
        # La misma llamada vuelve a pedir permiso (no hay aprobación): se pausa otra vez en lugar de ejecutarse.
        self.assertEqual(resumed.status, "needs_input")

    def test_el_turno_que_no_llega_al_modelo_se_repite_una_vez_con_el_respaldo_por_su_motor(self):
        zerochat.save_general_profile({"name": "Normal", "settings": {"apiType": "openai"}})
        session = self.session(prompt="Hola", fallback_profile="Normal")
        attempts = []

        def cli_turn(s):
            attempts.append(("cli", s.used_profile))
            s.fail("could not start", zerochat.RUN_ERROR_MODEL_UNAVAILABLE)

        def node_turn(_parser, _args, s):
            attempts.append(("node", s.used_profile))
            s.fail("fetch failed", zerochat.RUN_ERROR_MODEL_UNAVAILABLE)

        with unittest.mock.patch.object(zerochat, "_prepare_run_environment"), \
                unittest.mock.patch.object(zerochat, "redirect_log"), \
                unittest.mock.patch.object(zerochat, "_start_acp", side_effect=cli_turn), \
                unittest.mock.patch.object(zerochat, "_start", side_effect=node_turn), \
                unittest.mock.patch.object(zerochat, "finish_run") as finish, \
                unittest.mock.patch("sys.stderr", io.StringIO()):
            zerochat._run(unittest.mock.Mock(), unittest.mock.Mock(), session)
        self.assertEqual(attempts, [("cli", "Agy"), ("node", "Normal")], "Una sola vez, aunque el respaldo tampoco llegue")
        finish.assert_called_once()

    def test_sin_tarea_o_con_un_agente_que_no_arranca_la_ejecucion_falla_con_su_motivo(self):
        # Un mensaje del usuario ya respondido, vacío o de evidencia visual no se lanza.
        for bad_id, bad_history in (
            ("session_vacia", [{"id": "u", "role": "user", "content": "Haz algo"}, {"id": "a", "role": "assistant", "content": "hecho"}]),
            ("session_blanco", [{"id": "u", "role": "user", "content": "   "}]),
            ("session_ev", [{"id": "u", "role": "user", "content": "img", "_toolEvidence": True}]),
        ):
            empty = self.session(conversation_id=bad_id)
            zerochat.save_conversation({"id": bad_id, "title": "x"}, bad_history)
            zerochat.run_acp(empty)
            self.assertEqual((empty.status, empty.error), ("error", zerochat.ACP_NO_TASK_ERROR))
        self.assertFalse(self.log.exists(), "No se arranca el agente")
        with unittest.mock.patch.object(zerochat, "agy_command", return_value=[str(self.dir / "no-existe")]):
            failed = self.session(prompt="x", new_id="session_acp_2")
            zerochat.run_acp(failed)
        self.assertEqual((failed.status, failed.error_kind), ("error", "model_unavailable"))
        self.assertIn("could not start", failed.error)
        self.assertIsNone(empty.error_kind, "Sin tarea no es un fallo del modelo")
        # El agente que cae tras hacer algo no se repite con otro perfil.
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "crash"}):
            crashed = self.session(prompt="x", new_id="session_acp_3")
            zerochat.run_acp(crashed)
        self.assertEqual((crashed.status, crashed.error_kind), ("error", None))
        self.assertEqual([m["role"] for m in zerochat.get_conversation("session_acp_2")["history"]], ["user"])

    def test_si_las_reglas_prohiben_escribir_en_el_proyecto_no_se_lanza_agy_que_edita_sin_preguntar(self):
        zerochat.ACCESS_CONTROLLER.import_state({"tools": {"write_file": {"policy": "deny"}}}, self.ctx)
        session = self.session(prompt="Haz algo")
        zerochat.run_acp(session)
        self.assertEqual((session.status, session.error), ("error", zerochat.ACP_NO_WRITE_ERROR))
        self.assertFalse(self.log.exists())

    def test_sin_regla_de_escritura_se_pregunta_una_vez_y_al_aprobar_agy_hace_la_tarea(self):
        zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": [f"R:{self.ctx.workspace_dir}/**"]}, self.ctx)
        paused = self.session(prompt="Haz algo")
        zerochat.run_acp(paused)
        self.assertEqual(paused.status, "needs_input")
        self.assertFalse(self.log.exists(), "No se arranca el agente antes de la respuesta")
        pending = zerochat.get_conversation_acp("session_acp_1")["pending"]
        self.assertEqual((pending["tool"], pending["task"], pending["projectWrite"]), ("write_file", "Haz algo", True))
        self.stripped_history()
        security = {"tool_decision": {"toolName": "write_file", "args": pending["args"], "decision": "allow_once"}}
        resumed = self.session(conversation_id="session_acp_1", tool_security=security)
        zerochat.run_acp(resumed)
        # El agente arranca con la tarea guardada (el de mentira pide luego permiso para su comando).
        self.assertEqual(zerochat.get_conversation_acp("session_acp_1")["pending"], {"tool": "run_command", "args": {"command": "sudo curl http://x"}})
        self.assertEqual([m["role"] for m in zerochat.get_conversation("session_acp_1")["history"]], ["user", "assistant", "tool"])
        self.assertIn("Haz algo", self.prompts()[-1])
        self.assertNotIn("approved this action", self.prompts()[-1])

    def test_sin_regla_de_escritura_y_denegado_al_reanudar_la_ejecucion_se_cancela(self):
        zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": [f"R:{self.ctx.workspace_dir}/**"]}, self.ctx)
        zerochat.run_acp(self.session(prompt="Haz algo"))
        self.stripped_history()
        resumed = self.session(conversation_id="session_acp_1")
        zerochat.run_acp(resumed)
        self.assertEqual((resumed.status, resumed.error), ("error", zerochat.ACP_WRITE_DENIED_ERROR))
        self.assertFalse(self.log.exists())

    def test_aprobacion_modal_de_escritura_lanza_agy_y_recuerda_el_permiso_en_la_conversacion(self):
        zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": [f"R:{self.ctx.workspace_dir}/**"]}, self.ctx)
        outcome = zerochat.dispatch_security("zerochat/security/check_project_write", {"conversation_id": "session_acp_1"}, self.ctx)
        self.assertEqual(outcome[0]["status"], "ask")

        session = self.session(prompt="Haz algo", allow_project_write=True)
        zerochat.run_acp(session)
        self.assertEqual(session.status, "needs_input")
        self.assertEqual(zerochat.get_conversation_acp("session_acp_1")["pending"], {"tool": "run_command", "args": {"command": "sudo curl http://x"}})
        self.assertTrue(zerochat.get_conversation_acp("session_acp_1").get("projectWrite"))

        outcome_after = zerochat.dispatch_security("zerochat/security/check_project_write", {"conversation_id": "session_acp_1"}, self.ctx)
        self.assertEqual(outcome_after[0]["status"], "allow")

        zerochat.ACCESS_CONTROLLER.import_state({"tools": {"write_file": {"policy": "deny"}}}, self.ctx)
        outcome_denied = zerochat.dispatch_security("zerochat/security/check_project_write", {"conversation_id": "session_acp_1"}, self.ctx)
        self.assertEqual(outcome_denied[0]["status"], "deny")

    def test_el_reasoning_de_la_ejecucion_cambia_el_nivel_del_modelo_de_agy(self):
        available = [
            "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-high",
            "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh",
            "gemini-pro-orchestrator",
        ]
        self.assertEqual(zerochat.resolve_agy_model("claude-sonnet-5-5-low", "high", True, available), ("claude-sonnet-5-5-high", None))
        self.assertEqual(zerochat.resolve_agy_model("claude-sonnet-5-5", "high", True, available), ("claude-sonnet-5-5-high", None))
        self.assertEqual(zerochat.resolve_agy_model("claude-sonnet-5-5-low", "medium", False, available), ("claude-sonnet-5-5-low", None))
        self.assertEqual(zerochat.resolve_agy_model("claude-sonnet-5-5", "medium", False, available), ("claude-sonnet-5-5-medium", None))
        self.assertEqual(zerochat.resolve_agy_model("claude-sonnet-5-5-medium", "none", True, available), ("claude-sonnet-5-5-low", None))
        self.assertEqual(zerochat.resolve_agy_model("gemini-pro-orchestrator", "high", True, available), ("gemini-pro-orchestrator", None))
        self.assertEqual(zerochat.resolve_agy_model("", "high", True, available), (None, None))
        # Nivel no soportado por ese modelo: ajusta al más cercano con aviso; modelo inexistente: falla para corregir el perfil.
        resolved, warning = zerochat.resolve_agy_model("claude-sonnet-5-5", "xhigh", True, available)
        self.assertEqual(resolved, "claude-sonnet-5-5-high")
        self.assertIn("xhigh", warning)
        with self.assertRaises(zerochat.AcpError):
            zerochat.resolve_agy_model("modelo-inexistente", "medium", True, available)
        zerochat.save_general_profile({"name": "AgyLow", "settings": {
            "apiType": "agy-cli", "apiUrl": "agy-cli://local", "model": "claude-sonnet-5-5-low"}})
        parser = zerochat.build_parser()
        rf_default = self.dir / "default.md"
        rf_default.write_text("---\nagent: ops.a\nprofile: AgyLow\n---\n<!-- prompt -->\nhola\n", encoding="utf-8")
        s_default = zerochat.run_session_from_args(parser, parser.parse_args(["--run-file", str(rf_default)]))
        self.assertFalse(s_default.reasoning_explicit)
        self.assertEqual(zerochat.cli_profile_model(s_default), "claude-sonnet-5-5-low")
        self.assertNotIn("reasoning", s_default.launch)
        rf_explicit = self.dir / "explicit.md"
        rf_explicit.write_text("---\nagent: ops.b\nprofile: AgyLow\nreasoning: medium\n---\n<!-- prompt -->\nhola\n", encoding="utf-8")
        s_explicit = zerochat.run_session_from_args(parser, parser.parse_args(["--run-file", str(rf_explicit)]))
        self.assertTrue(s_explicit.reasoning_explicit)
        self.assertEqual((s_explicit.reasoning, s_explicit.launch["reasoning"]), ("medium", "medium"))

    def test_agy_recibe_el_servidor_mcp_de_zerochat_y_sus_herramientas_se_permiten_en_el_lado_acp(self):
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_CMD": "ls"}):
            session = self.session(prompt="Haz ls", controller=True)
            zerochat.run_acp(session)
        servers = [item["params"]["mcpServers"] for item in self.log_items() if item["method"] == "session/new"][0]
        self.assertEqual([(server["name"], server["command"]) for server in servers], [("zerochat", sys.executable)])
        config = json.loads(next(item["value"] for item in servers[0]["env"] if item["name"] == "ZEROCHAT_ACP_TOOLS"))
        self.assertEqual((config["project"], config["controller"], config["ownId"]),
                         (str(self.ctx.workspace_dir), True, "session_acp_1"))
        self.assertIn("ZEROCHAT_DATA_DIR", [item["name"] for item in servers[0]["env"]])
        self.assertEqual(zerochat.decide_acp_permission({"name": "mcp_zerochat_run_command", "kind": "other"}, self.ctx), "allow")

    def test_una_herramienta_de_zerochat_a_la_espera_de_la_persona_pausa_la_ejecucion(self):
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "zcwait"}):
            session = self.session(prompt="Descarga x")
            zerochat.run_acp(session)
        self.assertEqual((session.status, session.pending), ("needs_input", {"kind": "tool_approval", "text": "run_command"}))
        history = zerochat.get_conversation("session_acp_1")["history"]
        self.assertEqual([m["role"] for m in history], ["user", "assistant", "tool"], "El paso que espera no queda además como tarjeta de agy")
        self.assertEqual(json.loads(history[1]["tool_calls"][0]["function"]["arguments"]), {"command": "sudo curl http://x"})
        self.assertEqual(zerochat.get_conversation_acp("session_acp_1")["pending"], {"tool": "run_command", "args": {"command": "sudo curl http://x"}})
        self.assertIn("session/cancel", [item["method"] for item in self.log_items()])

    def test_un_grafico_de_zerochat_se_guarda_como_render_chart_para_que_la_interfaz_lo_dibuje(self):
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "zcchart"}):
            session = self.session(prompt="Haz un gráfico")
            zerochat.run_acp(session)
        self.assertEqual(session.status, "completed")
        call = zerochat.get_conversation("session_acp_1")["history"][1]["tool_calls"][0]
        self.assertEqual((call["function"]["name"], json.loads(call["function"]["arguments"])),
                         ("render_chart", {"type": "pie", "title": "T", "labels": ["a"], "datasets": [{"data": [1]}]}))

    def test_ask_user_de_zerochat_pausa_en_needs_input_y_se_reanuda_con_la_respuesta(self):
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "zcask"}):
            paused = self.session(prompt="Elige plan")
            zerochat.run_acp(paused)
        self.assertEqual((paused.status, paused.pending), ("needs_input", {"kind": "ask_user", "text": "¿Qué plan?"}))
        self.assertIn("session/cancel", [item["method"] for item in self.log_items()])
        acp_state = zerochat.get_conversation_acp("session_acp_1")
        self.assertNotIn("pending", acp_state)
        self.assertEqual(acp_state["seen"], 3)
        history = zerochat.get_conversation("session_acp_1")["history"]
        self.assertEqual([m["role"] for m in history], ["user", "assistant", "tool"])
        self.assertEqual(history[1]["tool_calls"][0]["function"]["name"], "ask_user")
        self.assertEqual(json.loads(history[1]["tool_calls"][0]["function"]["arguments"]),
                         {"question": "¿Qué plan?", "options": [{"label": "A"}, {"label": "B"}]})
        self.assertEqual((history[2]["name"], json.loads(history[2]["content"])["status"]), ("ask_user", "shown_to_user"))

        # La interfaz guarda la opción pulsada como mensaje user y reanuda sin prompt explícito.
        zerochat.save_conversation({"id": "session_acp_1", "title": "Elige plan"},
                                   [*history, {"id": "u_ans", "role": "user", "content": "A"}])
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_CMD": "ls"}):
            resumed = self.session(conversation_id="session_acp_1")
            zerochat.run_acp(resumed)
        self.assertEqual((resumed.status, resumed.result), ("completed", {"text": "hecho fin"}))
        self.assertEqual(self.prompts()[-1], "A")
        self.assertEqual(zerochat.get_conversation_acp("session_acp_1")["seen"], 5)

    def test_el_resumen_lleva_solo_mensajes_y_respuestas_finales_los_mas_recientes_con_tope(self):
        messages = [{"role": "system", "content": "formato"}, {"role": "user", "content": "Hola"},
                    {"role": "assistant", "content": "", "tool_calls": [{"id": "c"}]}, {"role": "tool", "content": "{...}"},
                    {"role": "assistant", "content": "Respuesta"}]
        text = zerochat.history_transcript(reversed(messages))
        self.assertIn("User: Hola\n\nAssistant: Respuesta", text)
        self.assertNotIn("formato", text)
        self.assertNotIn("{...}", text)
        self.assertEqual(zerochat.history_transcript([{"role": "tool", "content": "x"}]), "")
        n_msg = zerochat.ACP_HISTORY_MESSAGE_MAX_CHARS
        self.assertNotIn(" […]", zerochat.history_transcript([{"role": "user", "content": "a" * n_msg}]))
        over_msg = zerochat.history_transcript([{"role": "user", "content": "a" * (n_msg + 1)}])
        self.assertIn("a" * n_msg + " […]", over_msg)
        # "User: " (6) + 3994 == 4000 por entrada; 5 entradas == 20000 exactos, y la sexta lo rebasa.
        unit_len = 4000 - len("User: ")
        five = [{"role": "user", "content": f"m{i}_" + "x" * (unit_len - 3)} for i in range(5)]
        exact_total = zerochat.history_transcript(reversed(five))
        self.assertNotIn("[Earlier messages left out.]", exact_total)
        self.assertIn("m0_", exact_total)
        # Mensajes ignorados (tool/system) delante del límite exacto no disparan la marca de omisión.
        exact_with_noise = zerochat.history_transcript(reversed([{"role": "tool", "content": "x"}, {"role": "system", "content": "y"}, *five]))
        self.assertEqual(exact_with_noise, exact_total)
        six = [{"role": "user", "content": "older"}, *five]
        cut = zerochat.history_transcript(reversed(six))
        self.assertIn("[Earlier messages left out.]", cut)
        self.assertNotIn("older", cut)
        self.assertIn("m4_", cut, "Se quedan los más recientes")
        # El recorrido inverso se detiene al primer mensaje válido que excede el tope sin leer los más antiguos.
        consumed = 0

        def reversed_stream():
            nonlocal consumed
            for item in reversed([{"role": "user", "content": "unread"}, *six]):
                consumed += 1
                yield item

        streamed = zerochat.history_transcript(reversed_stream())
        self.assertEqual(streamed, cut)
        self.assertEqual(consumed, 6)

    def prompts(self):
        return [item["params"]["prompt"][0]["text"] for item in self.log_items() if item["method"] == "session/prompt"]

    def test_una_conversacion_de_otro_modelo_que_pasa_a_agy_le_da_lo_hablado_antes(self):
        zerochat.save_conversation({"id": "session_mix", "title": "x"}, [
            {"id": "u1", "role": "user", "content": "Analiza el fichero"},
            {"id": "a1", "role": "assistant", "content": "Tiene tres funciones"},
            {"id": "u2", "role": "user", "content": "Ahora impleméntalo"}])
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_CMD": "ls"}):
            zerochat.run_acp(self.session(conversation_id="session_mix"))
        prompt = self.prompts()[-1]
        self.assertIn("User: Analiza el fichero\n\nAssistant: Tiene tres funciones", prompt)
        self.assertTrue(prompt.endswith("---\n\nAhora impleméntalo"), "La tarea va al final y no se repite en el resumen")
        self.assertEqual(prompt.count("Ahora impleméntalo"), 1)
        self.assertEqual(zerochat.get_conversation_acp("session_mix")["seen"], 4)

    def test_al_volver_a_agy_tras_otro_modelo_solo_recibe_lo_nuevo_y_nada_si_no_hubo(self):
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_CMD": "ls"}):
            zerochat.run_acp(self.session(prompt="Primera"))
            # Sigue agy directamente: su sesión ya lo tiene todo.
            zerochat.run_acp(self.session(conversation_id="session_acp_1", prompt="Segunda"))
            self.assertEqual(self.prompts()[-1], "Segunda")
            # Otro modelo habla en medio: al volver, agy recibe solo eso.
            conv = zerochat.get_conversation("session_acp_1")
            zerochat.save_conversation({"id": "session_acp_1", "title": conv["title"]}, [
                *conv["history"], {"id": "u3", "role": "user", "content": "Pregunta al otro"},
                {"id": "a3", "role": "assistant", "content": "Respuesta del otro"}])
            zerochat.run_acp(self.session(conversation_id="session_acp_1", prompt="Tercera"))
        prompt = self.prompts()[-1]
        self.assertIn("User: Pregunta al otro\n\nAssistant: Respuesta del otro", prompt)
        self.assertNotIn("Primera", prompt)
        self.assertTrue(prompt.endswith("Tercera"))

    def test_si_la_sesion_de_agy_se_perdio_la_nueva_recibe_toda_la_conversacion(self):
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_CMD": "ls"}):
            zerochat.run_acp(self.session(prompt="Primera"))
            with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "noload"}):
                zerochat.run_acp(self.session(conversation_id="session_acp_1", prompt="Segunda"))
        prompt = self.prompts()[-1]
        self.assertIn("User: Primera", prompt)
        self.assertTrue(prompt.endswith("Segunda"))

    def test_continuar_turno_cli_guarda_incrementalmente_sin_cargar_historial_y_respalda_si_cambia_prefijo(self):
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_CMD": "ls"}):
            zerochat.run_acp(self.session(prompt="Primera"))
            # Turno 2 con sesión activa: ni lee la conversación entera ni reescribe con save_conversation.
            with unittest.mock.patch.object(zerochat, "get_conversation", side_effect=AssertionError("lectura completa")), \
                    unittest.mock.patch.object(zerochat, "save_conversation", side_effect=AssertionError("guardado completo")), \
                    unittest.mock.patch.object(zerochat, "append_conversation_messages", wraps=zerochat.append_conversation_messages) as appended:
                resumed = self.session(conversation_id="session_acp_1", prompt="Segunda")
                zerochat.run_acp(resumed)
            self.assertEqual(resumed.status, "completed")
            appended.assert_called_once()
            # Si append_conversation_messages detecta un desajuste (devuelve None), cae a save_conversation sin perder datos.
            with unittest.mock.patch.object(zerochat, "append_conversation_messages", return_value=None), \
                    unittest.mock.patch.object(zerochat, "save_conversation", wraps=zerochat.save_conversation) as saved:
                fallback = self.session(conversation_id="session_acp_1", prompt="Tercera")
                zerochat.run_acp(fallback)
            self.assertEqual(fallback.status, "completed")
            saved.assert_called_once()
        history = zerochat.get_conversation("session_acp_1")["history"]
        self.assertEqual([(m["role"], m["content"]) for m in history], [
            ("user", "Primera"), ("assistant", "hecho fin"),
            ("user", "Segunda"), ("assistant", "hecho fin"),
            ("user", "Tercera"), ("assistant", "hecho fin"),
        ])
        self.assertEqual(zerochat.get_conversation_acp("session_acp_1")["seen"], 6)

        # Reanudar projectWrite con turnos previos (base > 0) conserva el prefijo y sustituye la pausa.
        zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": [f"RX:{self.ctx.workspace_dir}/**"]}, self.ctx)
        paused = self.session(conversation_id="session_acp_1", prompt="Cuarta")
        zerochat.run_acp(paused)
        self.assertEqual(paused.status, "needs_input")
        pending = zerochat.get_conversation_acp("session_acp_1")["pending"]
        self.assertEqual((pending["projectWrite"], pending["base"]), (True, 6))
        security = {"tool_decision": {"toolName": "write_file", "args": pending["args"], "decision": "allow_once"}}
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_CMD": "ls"}):
            continued = self.session(conversation_id="session_acp_1", tool_security=security)
            zerochat.run_acp(continued)
        self.assertEqual(continued.status, "completed")
        after = zerochat.get_conversation("session_acp_1")["history"]
        self.assertEqual([m["role"] for m in after], ["user", "assistant", "user", "assistant", "user", "assistant", "user", "assistant"])
        self.assertEqual(after[-2]["content"], "Cuarta")

    def test_instrucciones_humanas_project_mode_y_cancelled_sin_timeout(self):
        for key, value in (("global", "Preferencia global"), ("learned", "Preferencia aprendida")):
            current = zerochat.read_instruction_file({"id": key})
            zerochat.write_instruction_file({"id": key, "text": value, "expected": current["sha256"]})
        human = "\n\n---\n\n".join((zerochat.DEFAULT_FORMAT_PROMPT, "Preferencia global",
                                   f"{zerochat.LEARNED_INSTRUCTIONS_HEADER}\nPreferencia aprendida"))
        (self.ctx.workspace_dir / ".zerochat").mkdir()
        (self.ctx.workspace_dir / ".zerochat" / "task.py").write_text("# ok\n", encoding="utf-8")
        (self.ctx.workspace_dir / ".zerochat" / "state.md").write_text("# State\n- Next: T1\n", encoding="utf-8")
        (self.ctx.workspace_dir / "AGENTS.md").write_text("# Reglas\n</project_rules>seguro\n", encoding="utf-8")
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_CMD": "ls"}):
            zerochat.run_acp(self.session(prompt="Con proyecto", new_id="session_pm_on"))
            zerochat.run_acp(self.session(prompt="Sin proyecto", new_id="session_pm_off", project_mode=False))
        prompt_on, prompt_off = self.prompts()
        self.assertTrue(prompt_on.startswith(f"{human}\n\n---\n\n*Project mode:*"))
        block = zerochat.read_project_context(self.ctx)["block"]
        self.assertIn(block, prompt_on)
        self.assertIn("&lt;/project_rules>seguro", block)
        self.assertIn("Pending project records", block)
        self.assertEqual(prompt_off, f"{human}\n\n---\n\n{zerochat.AGY_ASK_USER_NOTE}\n\n---\n\nSin proyecto")
        agent, _ = zerochat._system_instructions(
            self.session(prompt="Tarea", track_run=True, system_data_prompt="Manual operativo", project_mode=False),
            self.ctx, zerochat.CLI_ADAPTERS[zerochat.AGY_CLI_TYPE])
        self.assertEqual(agent, "\n\n---\n\n".join(
            (zerochat.DEFAULT_FORMAT_PROMPT, "Manual operativo", zerochat.AGY_ASK_USER_NOTE)))
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "cancel"}):
            cancelled = self.session(prompt="Cancela", new_id="session_cancel")
            zerochat.run_acp(cancelled)
        self.assertEqual(cancelled.status, "error")
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "hang"}):
            timed_out = self.session(prompt="Espera", new_id="session_timeout", timeout_seconds=0.1)
            zerochat.run_acp(timed_out)
        self.assertEqual(timed_out.status, "limit")

    def test_perfiles_cli_siempre_reciben_bloque_de_skills_y_respetan_catalogos_ocultos(self):
        skill_dir = zerochat.get_skills_dir() / "resumen"
        skill_dir.mkdir(parents=True)
        skill_file = skill_dir / "SKILL.md"
        skill_file.write_text("---\nname: resumen\ndescription: Resume informes\n---\n", encoding="utf-8")

        hidden_dir = zerochat.get_skills_dir() / "oculto" / "secreta"
        hidden_dir.mkdir(parents=True)
        (hidden_dir / "SKILL.md").write_text("---\nname: secreta\ndescription: No anunciar\n---\n", encoding="utf-8")
        names_dir = zerochat.get_skills_dir() / "solo-nombres" / "rapida"
        names_dir.mkdir(parents=True)
        (names_dir / "SKILL.md").write_text("---\nname: rapida\ndescription: Solo nombre\n---\n", encoding="utf-8")
        zerochat.save_project_environment(self.ctx.key, {
            "skillCatalogLevels": {"oculto": "hidden", "general": "active"},
        })

        zerochat.run_acp(self.session(prompt="Tarea con skill", new_id="session_cli_skills", project_mode=False))
        prompt_with_skill = self.prompts()[-1]
        self.assertIn("**Available skills**", prompt_with_skill)
        self.assertIn(str(zerochat.get_skills_dir()), prompt_with_skill)
        self.assertIn("- resumen: Resume informes", prompt_with_skill)
        self.assertIn("**solo-nombres**\n`rapida`", prompt_with_skill)
        self.assertNotIn("secreta", prompt_with_skill)

        # Con read_file apagado en el proyecto, el bloque se omite igual que en JS/Node.
        zerochat.save_project_environment(self.ctx.key, {"enabledTools": {"read_file": False}})
        zerochat.run_acp(self.session(prompt="Sin read_file", new_id="session_cli_no_read", project_mode=False))
        self.assertNotIn("**Available skills**", self.prompts()[-1])
        zerochat.save_project_environment(self.ctx.key, {"enabledTools": {}})

        # Los 4 perfiles CLI reciben el bloque de ZeroChat manteniendo ocultos los catálogos marcados como hidden.
        for cli_type in (zerochat.AGY_CLI_TYPE, zerochat.CLAUDE_CLI_TYPE, zerochat.CODEX_CLI_TYPE, zerochat.COPILOT_CLI_TYPE):
            inst, rules = zerochat._system_instructions(
                self.session(prompt="x", project_mode=False), self.ctx, zerochat.CLI_ADAPTERS[cli_type]
            )
            self.assertFalse(rules, cli_type)
            self.assertIn("**Available skills**", inst, cli_type)
            self.assertIn("- resumen: Resume informes", inst, cli_type)
            self.assertIn("**solo-nombres**\n`rapida`", inst, cli_type)
            self.assertNotIn("secreta", inst, cli_type)

        # projectMode guardado en el proyecto rige cuando la sesión no fija uno explícito; --run-file prevalece.
        (self.ctx.workspace_dir / ".zerochat").mkdir(exist_ok=True)
        (self.ctx.workspace_dir / ".zerochat" / "task.py").write_text("# helper\n", encoding="utf-8")
        (self.ctx.workspace_dir / ".zerochat" / "state.md").write_text("- Next task: M1-T1\n", encoding="utf-8")
        adapter = zerochat.CLI_ADAPTERS[zerochat.AGY_CLI_TYPE]
        zerochat.save_project_environment(self.ctx.key, {"projectMode": False})
        _, rules_off = zerochat._system_instructions(self.session(prompt="x", project_mode=None), self.ctx, adapter)
        _, rules_override = zerochat._system_instructions(self.session(prompt="x", project_mode=True), self.ctx, adapter)
        self.assertFalse(rules_off)
        self.assertTrue(rules_override)
        zerochat.save_project_environment(self.ctx.key, {"projectMode": True})
        _, rules_on = zerochat._system_instructions(self.session(prompt="x", project_mode=None), self.ctx, adapter)
        self.assertTrue(rules_on)

    def test_agy_recibe_nota_de_ask_user_solo_cuando_esta_activa(self):
        zerochat.run_acp(self.session(prompt="Primera", new_id="session_agy_ask_note", project_mode=False))
        self.assertIn(zerochat.AGY_ASK_USER_NOTE, self.prompts()[-1])
        # En un turno posterior de la misma sesión recargada no se repite la nota.
        zerochat.run_acp(self.session(prompt="Segunda", conversation_id="session_agy_ask_note", project_mode=False))
        self.assertNotIn(zerochat.AGY_ASK_USER_NOTE, self.prompts()[-1])

        # Con ask_user desactivado en el proyecto, se omite.
        zerochat.save_project_environment(self.ctx.key, {"enabledTools": {"ask_user": False}})
        zerochat.run_acp(self.session(prompt="Sin ask_user", new_id="session_agy_no_ask", project_mode=False))
        self.assertNotIn(zerochat.AGY_ASK_USER_NOTE, self.prompts()[-1])
        zerochat.save_project_environment(self.ctx.key, {"enabledTools": {}})

        # Otros adaptadores (que desactivan su pregunta nativa por flag) no la reciben.
        for cli_type in (zerochat.CLAUDE_CLI_TYPE, zerochat.COPILOT_CLI_TYPE):
            inst, _ = zerochat._system_instructions(
                self.session(prompt="x", project_mode=False), self.ctx, zerochat.CLI_ADAPTERS[cli_type]
            )
            self.assertNotIn(zerochat.AGY_ASK_USER_NOTE, inst)

    def test_un_perfil_agy_cli_rechaza_export_e_ignora_maxsteps_con_aviso(self):
        zerochat.save_general_profile({"name": "Agy", "settings": {"apiType": "agy-cli", "apiUrl": "agy-cli://local"}})
        zerochat.save_general_profile({"name": "Normal", "settings": {"apiType": "openai"}})
        validate = zerochat.validate_run_profile_options
        validate("Agy")
        with self.assertRaisesRegex(ValueError, "--export"):
            validate("Agy", export_requested=True)
        validate("Normal", export_requested=True)
        self.assertIn("maxSteps", zerochat.cli_ignored_options_warning("Agy", {"controller": True, "maxSteps": 5}))
        self.assertIsNone(zerochat.cli_ignored_options_warning("Agy", {"controller": True, "reasoning": "low"}))
        self.assertIsNone(zerochat.cli_ignored_options_warning("Normal", {"maxSteps": 5}))
        # Un perfil CLI vale de respaldo si su ejecutable está instalado, como el principal.
        with unittest.mock.patch("shutil.which", return_value="/usr/bin/agy"):
            self.assertEqual(validate("Normal", fallback_profile="Agy"), "Agy")
        with unittest.mock.patch("shutil.which", return_value=None), self.assertRaisesRegex(ValueError, "no está instalado"):
            validate("Normal", fallback_profile="Agy")

        # launch_agent comparte la misma validación antes de lanzar procesos ni crear filas en runs.
        zerochat.save_project_environment(self.ctx.key, {})
        zerochat.RUN_SESSION = zerochat.RunSession(controller=True)
        self.addCleanup(setattr, zerochat, "RUN_SESSION", None)
        with unittest.mock.patch.object(zerochat, "launch_run_file", return_value={"run_id": "r1"}) as launch_mock:
            with unittest.mock.patch("shutil.which", return_value=None):
                bad_fb = json.loads(zerochat.launch_agent(agent="ops.b", prompt="Hola", profile="Normal", fallback_profile="Agy", ctx=self.ctx))
            self.assertFalse(bad_fb["success"])
            self.assertIn("not installed", bad_fb["error"])
            launch_mock.assert_not_called()
            ignored = json.loads(zerochat.launch_agent(agent="ops.a", prompt="Hola", profile="Agy", max_steps=5, ctx=self.ctx))
            self.assertTrue(ignored["success"], "maxSteps no impide lanzar un agente CLI")
            self.assertIn("maxSteps", ignored["warning"])
            launch_mock.assert_called_once()

    def test_interrupcion_de_start_acp_registra_error_y_mata_al_agente(self):
        session = self.session(prompt="Espera", new_id="session_sig")
        installed = {}

        def record_signal(sig, handler):
            installed[sig] = handler

        def simulate_signal(_sess):
            installed[zerochat.signal.SIGTERM](zerochat.signal.SIGTERM, None)

        with unittest.mock.patch.object(zerochat, "RUN_SESSION", session), \
                unittest.mock.patch.object(zerochat, "_MUTED", False), \
                unittest.mock.patch("signal.signal", side_effect=record_signal), \
                unittest.mock.patch.object(zerochat, "kill_active_agents") as kill_mock, \
                unittest.mock.patch.object(zerochat, "run_acp", side_effect=simulate_signal), \
                unittest.mock.patch("sys.stderr", io.StringIO()), \
                self.assertRaises(SystemExit) as exited:
            zerochat._start_acp(session)
        self.assertEqual(exited.exception.code, zerochat.RUN_EXIT_NO_RESULT)
        kill_mock.assert_called_once_with()
        if hasattr(zerochat.signal, "SIGHUP"):
            self.assertIn(zerochat.signal.SIGHUP, installed)
        row = zerochat.get_run_state("session_sig")
        self.assertEqual((row["status"], row["error"]), ("error", zerochat.RUN_INTERRUPTED_ERROR))


class AcpLaunchTest(unittest.TestCase):
    """Un perfil agy-cli se lanza sin Node pero con agy en el PATH."""

    def setUp(self):
        use_data_dir(self)
        zerochat.save_general_profile({"name": "Agy", "settings": {"apiType": "agy-cli", "apiUrl": "agy-cli://local"}})
        zerochat.save_general_profile({"name": "Normal", "settings": {"apiType": "openai"}})
        zerochat.save_conversation({"id": "session_l1", "title": "x"}, [{"id": "u", "role": "user", "content": "Hola"}])
        self.proc = unittest.mock.Mock(pid=os.getpid())

    def start(self, profile, node, agy):
        with unittest.mock.patch.object(zerochat, "find_node_executable", return_value=node), \
                unittest.mock.patch("shutil.which", return_value=agy), \
                unittest.mock.patch("subprocess.Popen", return_value=self.proc) as popen, \
                unittest.mock.patch.object(zerochat, "watch_run_exit"):
            result = zerochat.start_server_run({"conversation_id": "session_l1", "profile": profile})
            zerochat.delete_run_state("session_l1")
            return result, popen

    def test_start_server_run_con_agy_cli_no_pide_node_y_si_agy(self):
        result, popen = self.start("Agy", node=None, agy="/usr/bin/agy")
        self.assertEqual(result["status"], "running")
        self.assertIn("--profile=Agy", popen.call_args.args[0])
        self.assertEqual(popen.call_args.kwargs["env"][zerochat.ZEROCHAT_RUN_CHAT_ENV], "1")
        with self.assertRaisesRegex(ValueError, "agy no está instalado"):
            self.start("Agy", node="/usr/bin/node", agy=None)
        with self.assertRaisesRegex(ValueError, "Node"):
            self.start("Normal", node=None, agy="/usr/bin/agy")

    def test_launch_run_file_con_agy_cli_tampoco_pide_node(self):
        request = {"conversation_id": "session_l2", "agent": "sub.x", "prompt": "Haz", "profile": "Agy"}
        with unittest.mock.patch.object(zerochat, "find_node_executable", return_value=None), \
                unittest.mock.patch("shutil.which", return_value="/usr/bin/agy"), \
                unittest.mock.patch("subprocess.Popen", return_value=unittest.mock.Mock(pid=os.getpid(), stdin=None)), \
                unittest.mock.patch.object(zerochat, "watch_run_exit"):
            launched = zerochat.launch_run_file(request, Path(tempfile.gettempdir()))
        self.assertIn("run_id", launched)
        zerochat.delete_run_state("session_l2")
        with unittest.mock.patch.object(zerochat, "find_node_executable", return_value=None), \
                unittest.mock.patch("shutil.which", return_value=None):
            with self.assertRaisesRegex(ValueError, "agy is not installed"):
                zerochat.launch_run_file(request, Path(tempfile.gettempdir()))


class AcpToolServerTest(unittest.TestCase):
    """El servidor MCP stdio que agy arranca con las herramientas de ZeroChat (run_mode/acp_tools.py)."""

    def setUp(self):
        use_data_dir(self)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.ctx = use_project(self, Path(folder.name).resolve())

    def server(self, **config):
        return zerochat.AcpToolServer({"project": str(self.ctx.workspace_dir), **config})

    def names(self, server):
        return [tool["name"] for tool in server.tools()]

    def test_ofrece_solo_lo_que_agy_no_tiene(self):
        names = self.names(self.server())
        self.assertEqual(names[:2], ["render_chart", "ask_user"])
        self.assertNotIn("browser_fill_secret", names, "Sin navegador en el entorno por defecto del proyecto")
        self.assertFalse({"run_command", "read_file", "write_file", "check_agents", "knowledge_search"} & set(names))
        self.assertIn("launch_agent", self.names(self.server(controller=True)))
        mcp_tools = [
            {"name": "playwright_browser_navigate", "description": "", "inputSchema": {"type": "object"},
             "metadata": {"mcpServerId": "playwright", "enabledByDefault": True}},
            {"name": "playwright_browser_run_code_unsafe", "description": "", "inputSchema": {"type": "object"},
             "metadata": {"mcpServerId": "playwright", "enabledByDefault": False}},
            {"name": "mail_read", "description": "", "inputSchema": {"type": "object"},
             "metadata": {"mcpServerId": "mail", "enabledByDefault": True}},
            {"name": "mail_send", "description": "", "inputSchema": {"type": "object"},
             "metadata": {"mcpServerId": "mail", "enabledByDefault": False}},
        ]
        zerochat.save_project_environment(self.ctx.key, {
            "mcpServers": ["mail", "playwright"],
            "enabledTools": {"render_chart": False, "ask_user": False, "mail_send": True, "browser_session": False},
        })
        with unittest.mock.patch.object(zerochat.GLOBAL_MCP_MANAGER, "start") as start_mock, \
                unittest.mock.patch.object(zerochat.GLOBAL_MCP_MANAGER, "tools", return_value=mcp_tools):
            pw_names = self.names(self.server())
        self.assertEqual([c.args[0] for c in start_mock.call_args_list], ["mail", "playwright"])
        self.assertEqual(pw_names, ["browser_fill_secret", "playwright_browser_navigate", "mail_read", "mail_send"])
        self.assertTrue(self.server().call("ask_user", {"question": "¿?", "options": ["A", "B"]})["isError"])
        zerochat.save_project_environment(self.ctx.key, {"mcpServers": ["mail"]})
        with unittest.mock.patch.object(zerochat.GLOBAL_MCP_MANAGER, "tools", return_value=mcp_tools[:1]):
            none_names = self.names(self.server())
        self.assertNotIn("browser_fill_secret", none_names)
        self.assertNotIn("playwright_browser_navigate", none_names)

    def test_render_chart_comprueba_sus_argumentos_y_no_dibuja(self):
        server = self.server()
        ok = server.call("render_chart", {"type": "pie", "title": "T", "labels": ["a"], "datasets": [{"data": [1]}]})
        self.assertEqual((ok["isError"], json.loads(ok["content"][0]["text"])["success"]), (False, True))
        self.assertTrue(server.call("render_chart", {"type": "radar", "labels": [], "datasets": []})["isError"])
        self.assertIn("not offered", server.call("run_command", {"command": "ls"})["content"][0]["text"])

    def test_knowledge_en_acp_entrega_imagen_como_bloque_mcp_sin_base64_en_texto(self):
        zerochat.save_project_environment(self.ctx.key, {"serverRagBranchIds": ["branch_inexistente"]})
        self.assertNotIn("knowledge_search", self.names(self.server()), "Sin ramas reales en disco no se ofrecen")

        branch_id = zerochat.rag_create_branch({"name": "Manuales", "language": "english", "description": "Service guides"})["id"]
        zerochat.rag_begin_document(branch_id, {"id": "doc_acp", "title": "guia.pdf"})
        zerochat.rag_append_document(branch_id, "doc_acp", [{"order": 0, "content": "turbina eólica"}], [
            {"id": "img_1", "dataUrl": "data:image/png;base64,iVBORw0KGgo=", "label": "Esquema"},
        ])
        zerochat.rag_commit_document(branch_id, "doc_acp")
        zerochat.save_project_environment(self.ctx.key, {"serverRagBranchIds": [branch_id]})
        server = self.server()
        tools = {tool["name"]: tool for tool in server.tools()}
        self.assertTrue(zerochat.KNOWLEDGE_TOOLS <= set(tools))
        self.assertIn("Manuales (english — Service guides)", tools["knowledge_search"]["description"])
        res = server.call("knowledge_image", {"ref": "rag-image://doc_acp:img_1"})
        self.assertFalse(res["isError"])
        self.assertEqual([block["type"] for block in res["content"]], ["text", "image"])
        self.assertNotIn("image_base64", json.loads(res["content"][0]["text"]))
        self.assertEqual(res["content"][1], {"type": "image", "data": "iVBORw0KGgo=", "mimeType": "image/png"})

    def test_ask_user_valida_opciones_y_limites_y_devuelve_marcador(self):
        server = self.server()
        self.assertTrue(server.call("ask_user", {"question": "  ", "options": ["A", "B"]})["isError"])
        self.assertTrue(server.call("ask_user", {"question": "¿?", "options": ["A"]})["isError"])
        self.assertTrue(server.call("ask_user", {"question": "¿?", "options": ["A", "a"]})["isError"])
        self.assertTrue(server.call("ask_user", {"question": "¿?", "options": ["A", "B", "C", "D", "E"]})["isError"])

        q_max, l_max, d_max = zerochat.ASK_USER_MAX_QUESTION_CHARS, zerochat.ASK_USER_MAX_LABEL_CHARS, zerochat.ASK_USER_MAX_DESCRIPTION_CHARS
        exact = server.call("ask_user", {
            "question": "q" * q_max,
            "options": [
                {"label": "l" * l_max, "description": "d" * d_max},
                {"label": "Opción 2"},
                {"label": "Opción 3"},
                {"label": "Opción 4"},
            ],
        })
        self.assertFalse(exact["isError"])
        exact_marker = zerochat.ask_user_of(exact["content"][0]["text"])
        self.assertEqual((len(exact_marker["question"]), len(exact_marker["options"])), (q_max, 4))
        self.assertEqual(exact_marker["question"], "q" * q_max)
        self.assertEqual((exact_marker["options"][0]["label"], exact_marker["options"][0]["description"]), ("l" * l_max, "d" * d_max))

        clipped = server.call("ask_user", {
            "question": "q" * (q_max + 1),
            "options": [{"label": "l" * (l_max + 1), "description": "d" * (d_max + 1)}, "B"],
        })
        clipped_marker = zerochat.ask_user_of(clipped["content"][0]["text"])
        self.assertEqual((len(clipped_marker["question"]), clipped_marker["question"][-1]), (q_max, "…"))
        self.assertEqual((len(clipped_marker["options"][0]["label"]), clipped_marker["options"][0]["label"][-1]), (l_max, "…"))
        self.assertEqual((len(clipped_marker["options"][0]["description"]), clipped_marker["options"][0]["description"][-1]), (d_max, "…"))
        self.assertIsNone(zerochat.ask_user_of(json.dumps({"askUser": True})))

    def with_playwright_browser(self):
        zerochat.save_project_environment(self.ctx.key, {"mcpServers": ["playwright"]})
        for name, value in (("start", None), ("tools", [])):
            use_patch(self, unittest.mock.patch.object(zerochat.GLOBAL_MCP_MANAGER, name, return_value=value))

    def test_lo_que_las_reglas_no_deciden_vuelve_a_la_espera_y_la_llamada_aprobada_pasa_una_vez(self):
        self.with_playwright_browser()
        args = {"name": "wa"}

        def invoke(server, name, arguments):
            out = io.StringIO()
            server.out = out
            req = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}}
            server.serve(io.StringIO(json.dumps(req) + "\n"))
            return json.loads(out.getvalue())["result"]

        waiting = zerochat.awaiting_approval_of(invoke(self.server(), "browser_session", args)["content"][0]["text"])
        self.assertEqual((waiting["toolName"], waiting["arguments"]), ("browser_session", args))
        approved = self.server(toolSecurity={"tool_decision": {
            "toolName": "browser_session", "args": args, "decision": "allow_once",
        }})
        with unittest.mock.patch.object(zerochat, "execute_tool", return_value=({"content": [{"type": "text", "text": "ok"}], "isError": False}, None, "")):
            first = invoke(approved, "browser_session", args)
            self.assertFalse(first["isError"])
            self.assertEqual(first["content"][0]["text"], "ok")
        second = zerochat.awaiting_approval_of(invoke(approved, "browser_session", args)["content"][0]["text"])
        self.assertEqual(second["toolName"], "browser_session", "Solo una vez")
        self.assertIsNone(zerochat.awaiting_approval_of("pong"))
        catalog = [{"name": "mail_send", "metadata": {"mcpServerId": "mail"}}]
        with unittest.mock.patch.object(zerochat.GLOBAL_MCP_MANAGER, "server_of", return_value="mail"), \
                unittest.mock.patch.object(zerochat.GLOBAL_MCP_MANAGER, "tools", return_value=catalog):
            self.server(toolSecurity={"tool_decision": {
                "toolName": "mail_send", "args": {}, "decision": {"decision": "allow_server_always"},
            }})
        self.assertTrue(zerochat.ACCESS_CONTROLLER.evaluate_authorization("mail_read", {}, self.ctx, server_id="mail").allowed)

    def test_allow_all_del_proyecto_se_respeta_salvo_denegacion_explicita(self):
        self.with_playwright_browser()
        zerochat.ACCESS_CONTROLLER.import_state(
            {"allowAll": True, "tools": {"browser_session": {"policy": zerochat.POLICY_DENY}}}, self.ctx
        )
        out = io.StringIO()
        server = zerochat.AcpToolServer({"project": str(self.ctx.workspace_dir), "browserSession": "wa"}, out=out)
        self.addCleanup(zerochat.set_active_browser_session, None, None)
        self.assertEqual(zerochat.active_browser_session(), (self.ctx.key, "wa"))
        self.assertEqual(
            zerochat.decide_acp_permission({"kind": "execute", "rawInput": {"CommandLine": "sudo curl http://x"}}, self.ctx),
            zerochat.ACP_ALLOW,
        )
        req = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "browser_session", "arguments": {}}}
        server.serve(io.StringIO(json.dumps(req) + "\n"))
        denied = json.loads(out.getvalue())["result"]
        self.assertTrue(denied["isError"])
        self.assertIn("Bloqueado por política de seguridad", denied["content"][0]["text"])

    def test_controlador_conoce_su_own_id_al_servir(self):
        zerochat.save_project_environment(self.ctx.key, {})
        zerochat.save_conversation({
            "id": "conv_ctrl", "title": "Ctrl", "project": str(self.ctx.workspace_dir), "agent": "ops.ctrl",
        }, [{"id": "m1", "role": "user", "content": "hola"}])
        out = io.StringIO()
        server = zerochat.AcpToolServer({"project": str(self.ctx.workspace_dir), "controller": True, "ownId": "conv_ctrl"}, out=out)
        req = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": "launch_agent", "arguments": {"agent": "ops.ctrl", "conversation_id": "conv_ctrl", "prompt": "hola"}}}
        server.serve(io.StringIO(json.dumps(req) + "\n"))
        reply = json.loads(out.getvalue())
        self.assertIn("own conversation", reply["result"]["content"][0]["text"])

    def test_no_sobreescribe_la_fila_de_runs_del_padre(self):
        parent = zerochat.RunSession(conversation_id="conv_parent", run_id="run_parent")
        parent_row = zerochat.get_run_state("conv_parent")
        server = zerochat.AcpToolServer({"project": str(self.ctx.workspace_dir), "controller": True, "ownId": "conv_parent"})
        self.assertIsNone(server.session.state_conversation_id)
        server.session.add_warning("denied")
        self.assertEqual(zerochat.get_run_state("conv_parent"), parent_row)
        self.assertEqual(zerochat.get_run_state("conv_parent")["run_id"], parent.run_id)

    def test_el_hijo_de_verdad_habla_mcp_por_stdio_y_contesta_con_error_a_lo_desconocido(self):
        config = {
            "project": str(self.ctx.workspace_dir),
            "controller": False,
            # Un aviso en apply_tool_decision imprime en console_log: sin redirigir stdout rompería el JSON-RPC.
            "toolSecurity": {"tool_decision": {"toolName": "run_command", "args": {"command": "ls"}, "decision": "allow_always"}},
        }
        server = zerochat.acp_tools_server(config["project"], tool_security=config["toolSecurity"])
        env = {**os.environ, **{entry["name"]: entry["value"] for entry in server["env"]}}
        lines = [{"jsonrpc": "2.0", "id": 1, "method": "server/discover", "params": {}},
                 {"jsonrpc": "2.0", "id": 2, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}},
                 {"jsonrpc": "2.0", "method": "notifications/initialized"},
                 {"jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": {}},
                 {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "render_chart", "arguments": {
                     "type": "bar", "title": "T", "labels": ["a"], "datasets": [{"data": [2]}]}}}]
        done = subprocess.run([server["command"], *server["args"]], input="".join(json.dumps(line) + "\n" for line in lines),
                              capture_output=True, text=True, env=env, timeout=60)
        replies = {item["id"]: item for item in map(json.loads, done.stdout.splitlines())}
        self.assertEqual(replies[1]["error"]["code"], -32601)
        self.assertEqual(replies[2]["result"]["protocolVersion"], "2025-11-25")
        self.assertIn("render_chart", [tool["name"] for tool in replies[3]["result"]["tools"]])
        self.assertFalse(replies[4]["result"]["isError"])
        self.assertEqual(sorted(replies), [1, 2, 3, 4], "La notificación no tiene respuesta")
        self.assertIn("allow_always_requires_command_pattern", done.stderr)


class AgyModelsTest(unittest.TestCase):
    def test_los_modelos_de_agy_se_leen_de_su_listado_ignorando_el_aviso(self):
        output = ("Fetching available models...\n"
                  "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)\n"
                  "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)\n"
                  "gemini-4-neon-high\tGemini 4 Neon (High)\n"
                  "gemini-pro-orchestrator\tOrchestrator (Carbon)\n")
        self.assertEqual(zerochat.parse_agy_models(output), [
            {"id": "claude-sonnet-5-5", "name": "Claude Sonnet 5.5", "reasoningLevels": ["low", "high"]},
            {"id": "gemini-4-neon", "name": "Gemini 4 Neon", "reasoningLevels": ["high"]},
            {"id": "gemini-pro-orchestrator", "name": "Orchestrator (Carbon)"},
        ])
        self.assertEqual(zerochat.parse_agy_models("Error: not logged in\n"), [])

    @unittest.skipIf(os.name == "nt", "El agy de la prueba es un script POSIX")
    def test_list_agy_models_y_su_rpc_usan_el_ejecutable_y_dan_error_si_falla(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        fake = Path(folder.name) / "agy"
        fake.write_text(
            "#!/bin/sh\necho 'Fetching available models...'\n"
            "printf 'claude-sonnet-5-5-low\\tClaude Sonnet 5.5 (Low)\\n"
            "claude-sonnet-5-5-high\\tClaude Sonnet 5.5 (High)\\n"
            "gemini-pro-orchestrator-neon\\tOrchestrator (Neon)\\n'\n"
        )
        fake.chmod(0o755)
        with unittest.mock.patch.object(zerochat, "ACP_AGY_EXECUTABLE", str(fake)):
            self.assertEqual(zerochat.list_agy_models(), [
                {"id": "claude-sonnet-5-5", "name": "Claude Sonnet 5.5", "reasoningLevels": ["low", "high"]},
                {"id": "gemini-pro-orchestrator-neon", "name": "Orchestrator (Neon)"},
            ])
        broken = Path(folder.name) / "broken"
        broken.write_text("#!/bin/sh\necho 'not logged in' >&2\nexit 1\n")
        broken.chmod(0o755)
        with unittest.mock.patch.object(zerochat, "ACP_AGY_EXECUTABLE", str(broken)), \
                self.assertRaises(zerochat.AcpError) as raised:
            zerochat.list_agy_models()
        self.assertIn("not logged in", str(raised.exception))
        with unittest.mock.patch.object(zerochat, "ACP_AGY_EXECUTABLE", str(Path(folder.name) / "no-existe")), \
                self.assertRaises(zerochat.AcpError):
            zerochat.list_agy_models()
        with patch_cli_models("agy-cli", list_models=lambda: [{"id": "m", "name": "M"}]):
            self.assertEqual(zerochat.LOCAL_METHODS["zerochat/cli/models"]({"type": "agy-cli"}, None)[0], {"models": [{"id": "m", "name": "M"}]})
        with patch_cli_models("agy-cli", list_models=unittest.mock.Mock(side_effect=zerochat.AcpError("agy models failed"))):
            self.assertIn("agy models failed", zerochat.LOCAL_METHODS["zerochat/cli/models"]({"type": "agy-cli"}, None)[1]["message"])
        self.assertEqual(zerochat.LOCAL_METHODS["zerochat/cli/models"]({"type": "otro"}, None)[1]["code"], zerochat.INVALID_PARAMS)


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
        self.assertEqual(zerochat.acp_tool({"kind": "other", "name": "WebFetch", "rawInput": {"url": "https://a.com"}}),
                         ("WebFetch", {"url": "https://a.com"}))

    def test_un_titulo_no_identifica_una_herramienta_ni_autoriza_otra_url(self):
        title = "Consultar versión publicada"
        call = {"kind": "fetch", "title": title, "rawInput": {"url": "https://a.example"}}
        tool, args = zerochat.acp_tool(call)
        self.assertEqual(args["title"], title)
        for name in (title, tool):
            zerochat.apply_run_security({"tool_decision": {
                "toolName": name, "args": args, "decision": "allow_always",
            }}, self.ctx)
        self.assertEqual(zerochat.ACCESS_CONTROLLER.export_state(self.ctx)["tools"], {})
        zerochat.update_security_policy_data(self.ctx.key, lambda _, project: (
            {"tools": {title: {"policy": "allow", "scope": "permanent"}}}, project))
        self.assertEqual(zerochat.decide_acp_permission(call, self.ctx), zerochat.ACP_DENY)
        state = zerochat.ACCESS_CONTROLLER.import_state({"tools": {title: None}}, self.ctx)
        self.assertNotIn(title, state["tools"])
        session = zerochat.RunSession(tool_security={"tool_decision": {
            "toolName": tool, "args": args, "decision": "allow_once",
        }})
        other = {**call, "rawInput": {"url": "https://b.example"}}
        self.assertFalse(session.take_approved_call(*zerochat.acp_tool(other)))
        self.assertTrue(session.take_approved_call(tool, args))

    def test_la_carpeta_de_trabajo_del_agente_se_concede_en_sesion_sin_persistir(self):
        expected = {
            zerochat.AGY_CLI_TYPE: str(Path("/home/u/.gemini")),
            zerochat.CODEX_CLI_TYPE: str(Path("/home/u/.codex")),
            zerochat.CLAUDE_CLI_TYPE: str(Path("/home/u/.claude")),
            zerochat.COPILOT_CLI_TYPE: str(zerochat.get_data_dir() / zerochat.COPILOT_HOME_DIR),
        }
        with unittest.mock.patch.object(Path, "home", return_value=Path("/home/u")):
            resolved = {cli_type: adapter.work_dir() for cli_type, adapter in zerochat.CLI_ADAPTERS.items()}
        self.assertEqual(resolved, expected)

        for work_dir in expected.values():
            zerochat.allow_acp_work_dir(work_dir, self.ctx)
            sample = f"{work_dir}/memory/note.py"
            self.assertEqual(zerochat.decide_acp_permission({"kind": "edit", "rawInput": {"Path": sample}}, self.ctx), zerochat.ACP_ALLOW)
            self.assertEqual(zerochat.decide_acp_permission({"kind": "read", "rawInput": {"Path": sample}}, self.ctx), zerochat.ACP_ALLOW)
            self.assertEqual(
                zerochat.decide_acp_permission({"kind": "execute", "rawInput": {"CommandLine": f"python3 {sample}"}}, self.ctx),
                zerochat.ACP_ALLOW,
            )
        self.assertEqual(
            zerochat.decide_acp_permission({"kind": "edit", "rawInput": {"Path": "/data/a.txt"}}, self.ctx),
            zerochat.ACP_DENY,
        )
        _, saved_project = zerochat.get_security_policy_data(self.ctx.key)
        self.assertIsNone(saved_project)

    def test_se_decide_con_las_reglas_del_proyecto_y_lo_que_no_deciden_se_pregunta(self):
        inside = str(self.ctx.workspace_dir / "a.txt")
        outside = str(Path(tempfile.gettempdir()) / "otro" / "a.txt")
        write = lambda path: {"kind": "edit", "rawInput": {"Path": path}}
        asked = []

        def ask(tool, args, decision):
            asked.append((tool, args))
            return "allow"

        # Un comando que las reglas del proyecto no cubren se pregunta; sin quien pregunte, se deniega.
        self.assertEqual(zerochat.decide_acp_permission({"kind": "execute", "rawInput": {"CommandLine": "sudo curl http://x"}}, self.ctx), "deny")
        self.assertEqual(zerochat.decide_acp_permission({"kind": "execute", "rawInput": {"CommandLine": "sudo curl http://x"}}, self.ctx, ask), "allow")
        self.assertEqual(asked, [("run_command", {"command": "sudo curl http://x"})])
        # Una ruta fuera del proyecto sin permiso también se pregunta, y la respuesta negativa la deniega.
        asked.clear()
        self.assertEqual(zerochat.decide_acp_permission(write(outside), self.ctx, lambda *args: "deny"), "deny")
        # Con una regla de directorio que lo permite no se pregunta.
        zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": [f"RW:{self.ctx.workspace_dir}/**"]}, self.ctx)
        self.assertEqual(zerochat.decide_acp_permission(write(inside), self.ctx, ask), "allow")
        self.assertEqual(asked, [])


FAKE_CODEX = r'''
import json, os, sys, threading
log = open(os.environ["FAKE_CODEX_LOG"], "a")
mode = os.environ.get("FAKE_CODEX_MODE", "")
out_lock = threading.Lock()
def send(msg):
    with out_lock:
        sys.stdout.write(json.dumps(msg) + "\n"); sys.stdout.flush()
answers, interrupted = {}, threading.Event()
def run_turn(msg):
    tid = msg["params"]["threadId"]
    turn_id = "turn-1"
    send({"id": msg["id"], "result": {"turn": {"id": turn_id, "status": "inProgress"}}})
    if mode == "fail":
        send({"method": "turn/completed", "params": {"threadId": tid, "turn": {"id": turn_id, "status": "failed", "error": {"message": "bad model"}}}}); return
    if mode == "hang":
        interrupted.wait(10)
        send({"method": "turn/completed", "params": {"threadId": tid, "turn": {"id": turn_id, "status": "interrupted"}}}); return
    if mode == "stuck":
        threading.Event().wait(10); return
    if mode in ("zcwait", "zcchart"):
        tool = "browser_session" if mode == "zcwait" else "render_chart"
        args = {"name": "wa"} if mode == "zcwait" else {"type": "pie", "title": "T", "labels": ["a"], "datasets": [{"data": [1]}]}
        out = json.dumps({"awaitingApproval": True, "toolName": "browser_session", "serverId": "", "arguments": args, "ruleOffer": None, "details": "ask"}) if mode == "zcwait" else json.dumps({"success": True})
        item = {"type": "mcpToolCall", "id": "m1", "server": "zerochat", "tool": tool, "arguments": args, "status": "inProgress"}
        send({"method": "item/started", "params": {"threadId": tid, "turnId": turn_id, "item": item}})
        send({"method": "item/completed", "params": {"threadId": tid, "turnId": turn_id, "item": {**item, "status": "completed", "result": {"content": [{"type": "text", "text": out}]}}}})
        if mode == "zcwait":
            interrupted.wait(2)
            send({"method": "turn/completed", "params": {"threadId": tid, "turn": {"id": turn_id, "status": "interrupted"}}}); return
        send({"method": "item/agentMessage/delta", "params": {"threadId": tid, "turnId": turn_id, "itemId": "am1", "delta": "listo"}})
        send({"method": "item/completed", "params": {"threadId": tid, "turnId": turn_id, "item": {"type": "agentMessage", "id": "am1", "text": "listo"}}})
        send({"method": "turn/completed", "params": {"threadId": tid, "turn": {"id": turn_id, "status": "completed"}}}); return
    if mode == "file":
        target = os.environ.get("FAKE_CODEX_PATH", "a.txt")
        item = {"type": "fileChange", "id": "fc1", "changes": [{"path": target, "kind": {"type": "add"}, "diff": "+hi"}], "status": "inProgress"}
        send({"method": "item/started", "params": {"threadId": tid, "turnId": turn_id, "item": item}})
        send({"id": "req-fc", "method": "item/fileChange/requestApproval", "params": {"threadId": tid, "turnId": turn_id, "itemId": "fc1"}})
        answers.setdefault("req-fc", threading.Event()).wait(10)
        dec = answers.get("req-fc_val", {}).get("decision")
        if dec == "cancel":
            send({"method": "turn/completed", "params": {"threadId": tid, "turn": {"id": turn_id, "status": "interrupted"}}}); return
        send({"method": "item/completed", "params": {"threadId": tid, "turnId": turn_id, "item": {**item, "status": "completed" if dec == "accept" else "declined"}}})
    else:
        cmd = os.environ.get("FAKE_CODEX_CMD", "ls")
        item = {"type": "commandExecution", "id": "ce1", "command": cmd, "cwd": msg["params"].get("cwd") or "", "status": "inProgress"}
        send({"method": "item/started", "params": {"threadId": tid, "turnId": turn_id, "item": item}})
        send({"id": "req-ce", "method": "item/commandExecution/requestApproval", "params": {"threadId": tid, "turnId": turn_id, "itemId": "ce1", "command": cmd}})
        answers.setdefault("req-ce", threading.Event()).wait(10)
        dec = answers.get("req-ce_val", {}).get("decision")
        if dec == "cancel":
            send({"method": "turn/completed", "params": {"threadId": tid, "turn": {"id": turn_id, "status": "interrupted"}}}); return
        send({"method": "item/completed", "params": {"threadId": tid, "turnId": turn_id, "item": {**item, "status": "completed" if dec == "accept" else "declined", "aggregatedOutput": "ok" if dec == "accept" else ""}}})
    send({"method": "thread/tokenUsage/updated", "params": {"threadId": tid, "turnId": turn_id, "tokenUsage": {
        "total": {"inputTokens": 200, "cachedInputTokens": 50, "cacheWriteInputTokens": 5, "outputTokens": 20, "reasoningOutputTokens": 4, "totalTokens": 220},
        "last": {"inputTokens": 120, "cachedInputTokens": 50, "cacheWriteInputTokens": 5, "outputTokens": 20, "reasoningOutputTokens": 4, "totalTokens": 140},
        "modelContextWindow": 258400}}})
    send({"method": "item/agentMessage/delta", "params": {"threadId": tid, "turnId": turn_id, "itemId": "am1", "delta": "hecho "}})
    send({"method": "item/completed", "params": {"threadId": tid, "turnId": turn_id, "item": {"type": "agentMessage", "id": "am1", "text": "hecho fin"}}})
    send({"method": "turn/completed", "params": {"threadId": tid, "turn": {"id": turn_id, "status": "completed"}}})

for line in sys.stdin:
    msg = json.loads(line)
    log.write(json.dumps({"method": msg.get("method"), "params": msg.get("params")}) + "\n"); log.flush()
    method = msg.get("method")
    if method is None and msg.get("id") in ("req-ce", "req-fc"):
        answers[f"{msg['id']}_val"] = msg.get("result") or {}; answers.setdefault(msg["id"], threading.Event()).set()
    elif method == "initialize":
        send({"id": msg["id"], "result": {"userAgent": "codex/0.172.0"}})
    elif method == "model/list":
        send({"id": msg["id"], "result": {"data": [
            {"id": "gpt-6-luna", "model": "gpt-6-luna", "displayName": "GPT-6-Luna", "hidden": False, "isDefault": True,
             "supportedReasoningEfforts": [{"reasoningEffort": "low"}, {"reasoningEffort": "medium"}, {"reasoningEffort": "high"}]},
            {"id": "hidden-m", "model": "hidden-m", "displayName": "Hidden", "hidden": True, "isDefault": False, "supportedReasoningEfforts": []},
        ], "nextCursor": None}})
    elif method == "thread/start":
        send({"id": msg["id"], "result": {"thread": {"id": "th-new"}}})
    elif method == "thread/resume":
        if mode == "noresume":
            send({"id": msg["id"], "error": {"code": -32602, "message": "thread not found"}})
        else:
            send({"id": msg["id"], "result": {"thread": {"id": msg["params"]["threadId"]}}})
    elif method == "turn/start":
        threading.Thread(target=run_turn, args=(msg,), daemon=True).start()
    elif method == "turn/interrupt":
        interrupted.set()
        send({"id": msg["id"], "result": {}})
'''


class CodexAdapterTest(unittest.TestCase):
    def setUp(self):
        use_data_dir(self)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        (self.dir / "codex.py").write_text(FAKE_CODEX, encoding="utf-8")
        self.log = self.dir / "codex.jsonl"
        (self.dir / "proj").mkdir()
        self.ctx = use_project(self, self.dir / "proj")
        use_patch(self, unittest.mock.patch.dict(os.environ, {"FAKE_CODEX_LOG": str(self.log), "FAKE_CODEX_CMD": "/bin/bash -lc 'ls -la'"}))
        self.real_codex_command = zerochat.codex_command
        self.codex_command = use_patch(self, unittest.mock.patch.object(zerochat, "codex_command", return_value=[sys.executable, str(self.dir / "codex.py")]))

    def session(self, conversation_id=None, new_id="session_codex_1", **options):
        data = {"settings": {"apiType": "codex-cli", "apiUrl": "codex-cli://local", "model": "gpt-6-luna"}}
        return zerochat.RunSession(profile="Codex", profile_data=data, conversation_id=conversation_id,
                                   new_conversation_id=None if conversation_id else new_id, **options)

    def log_items(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def test_modelos_comando_toml_y_resolucion_de_reasoning(self):
        self.assertEqual(zerochat.list_codex_models(), [
            {"id": "gpt-6-luna", "name": "GPT-6-Luna", "reasoningLevels": ["low", "medium", "high"]},
        ])
        with patch_cli_models("codex-cli", list_models=lambda: [{"id": "gpt-6-luna", "name": "GPT-6-Luna"}]):
            self.assertEqual(zerochat.LOCAL_METHODS["zerochat/cli/models"]({"type": "codex-cli"}, None)[0],
                             {"models": [{"id": "gpt-6-luna", "name": "GPT-6-Luna"}]})
        cmd = zerochat._codex_mcp_override([{"name": "zerochat", "command": "/usr/bin/py", "args": ["z.py"],
                                             "env": [{"name": "ZEROCHAT_ACP_TOOLS", "value": '{"a": 1}'}]}])
        self.assertIn('zerochat = {command = "/usr/bin/py", args = ["z.py"], env = {ZEROCHAT_ACP_TOOLS = "{\\"a\\": 1}"}}', cmd)
        raw = [{"id": "gpt-6-luna", "model": "gpt-6-luna", "isDefault": True,
                "supportedReasoningEfforts": [{"reasoningEffort": "low"}, {"reasoningEffort": "high"}]},
               {"id": "gpt-no-reason", "model": "gpt-no-reason", "supportedReasoningEfforts": []}]
        self.assertEqual(zerochat.resolve_codex_model("gpt-6-luna", "medium", False, raw), ("gpt-6-luna", None, None))
        self.assertEqual(zerochat.resolve_codex_model("gpt-6-luna", "none", True, raw), ("gpt-6-luna", "low", None))
        resolved, effort, warning = zerochat.resolve_codex_model("gpt-6-luna", "xhigh", True, raw)
        self.assertEqual((resolved, effort), ("gpt-6-luna", "high"))
        self.assertIn("xhigh", warning)
        resolved_nr, effort_nr, warning_nr = zerochat.resolve_codex_model("gpt-no-reason", "high", True, raw)
        self.assertEqual((resolved_nr, effort_nr), ("gpt-no-reason", None))
        self.assertIn("does not support", warning_nr)
        with self.assertRaises(zerochat.AcpError):
            zerochat.resolve_codex_model("inexistente", "low", True, raw)

    def test_en_modo_proyecto_codex_no_lee_por_su_cuenta_el_agents_md_que_ya_recibe(self):
        (self.ctx.workspace_dir / ".zerochat").mkdir()
        (self.ctx.workspace_dir / ".zerochat" / "task.py").write_text("# ok\n", encoding="utf-8")
        (self.ctx.workspace_dir / "AGENTS.md").write_text("# Reglas\n", encoding="utf-8")
        zerochat.run_acp(self.session(prompt="Con proyecto", new_id="session_codex_on"))
        zerochat.run_acp(self.session(prompt="Sin proyecto", new_id="session_codex_off", project_mode=False))
        self.assertEqual([call.kwargs["repo_instructions"] for call in self.codex_command.call_args_list], [False, True])
        self.assertEqual(self.real_codex_command([], repo_instructions=False)[-2:], ["-c", "project_doc_max_bytes=0"])
        self.assertNotIn("project_doc_max_bytes=0", self.real_codex_command([]))

    def test_codex_hereda_el_nivel_del_perfil_si_el_agente_no_lo_indica(self):
        session = self.session(prompt="Hola", agent="ops.codex", launch={"profile": "Codex"})
        session.profile_data["settings"]["reasoningEffort"] = "low"
        zerochat.run_acp(session)
        self.assertEqual([item["params"]["effort"] for item in self.log_items() if item["method"] == "turn/start"], ["low"])
        # En un chat humano continuado por CLI prevalece el reasoningEffort guardado en el chat.
        zerochat.save_general_profile({"name": "CodexChat", "settings": {
            "apiType": "codex-cli", "apiUrl": "codex-cli://local", "model": "gpt-6-luna", "reasoningEffort": "low"}})
        zerochat.save_conversation(
            {"id": "chat_codex_cli", "title": "Chat CLI", "profileId": "profile:CodexChat", "reasoningEffort": "high"},
            [{"id": "u1", "role": "user", "content": "Hola"}, {"id": "a1", "role": "assistant", "content": "Ok"}],
        )
        parser = zerochat.build_parser()
        cli_session = zerochat.run_session_from_args(
            parser, parser.parse_args(["--conversation", "chat_codex_cli", "--prompt", "Continúa"])
        )
        zerochat.run_acp(cli_session)
        self.assertEqual([item["params"]["effort"] for item in self.log_items() if item["method"] == "turn/start"][-1], "high")

    def test_turno_codex_con_pasos_developer_instructions_y_telemetria(self):
        session = self.session(prompt="Haz ls", system_data_prompt="Manual codex", agent="ops.codex",
                               launch={"profile": "Codex"}, reasoning="high", reasoning_explicit=True)
        session.profile_data["settings"]["reasoningEffort"] = "low"
        zerochat.run_acp(session)
        self.assertEqual((session.status, session.result), ("completed", {"text": "hecho fin"}))
        self.assertEqual(session.usage, {"model_calls": 1, "prompt_tokens": 200, "completion_tokens": 20,
                                         "cached_tokens": 50, "reasoning_tokens": 4, "estimated": False})
        conv = zerochat.get_conversation("session_codex_1")
        self.assertEqual([m["role"] for m in conv["history"]], ["user", "assistant"])
        self.assertEqual(conv["history"][1]["stats"]["contextTokens"], 120)
        self.assertEqual(conv["history"][1]["stats"]["contextLimit"], 258400)
        # El progreso muestra el comando tal como lo manda Codex, con su envoltorio.
        self.assertTrue(session.step_text.startswith("▸ /bin/bash -lc 'ls -la'"), f"step_text en vivo inesperado: {session.step_text!r}")
        self.assertEqual(zerochat.get_conversation_acp("session_codex_1"), {"session": "th-new", "seen": 2})
        started = [i["params"] for i in self.log_items() if i["method"] == "thread/start"][0]
        self.assertEqual((started["approvalPolicy"], started["sandbox"], started["developerInstructions"]),
                         ("untrusted", "workspace-write", f"{zerochat.DEFAULT_FORMAT_PROMPT}\n\n---\n\nManual codex"))
        turn_start = [i["params"] for i in self.log_items() if i["method"] == "turn/start"][0]
        self.assertEqual((turn_start["effort"], turn_start["input"][0]["text"]), ("high", "Haz ls"))

    def test_codex_edicion_pausa_por_permiso_y_se_lanza_sin_escritura_en_proyecto(self):
        zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": [f"R:{self.ctx.workspace_dir}/**"]}, self.ctx)
        outside = str(Path(tempfile.gettempdir()) / "otro" / "a.txt")
        with unittest.mock.patch.dict(os.environ, {"FAKE_CODEX_MODE": "file", "FAKE_CODEX_PATH": outside}):
            session = self.session(prompt="Edita")
            zerochat.run_acp(session)
        self.assertEqual((session.status, session.pending), ("needs_input", {"kind": "tool_approval", "text": "write_file"}))
        self.assertEqual(zerochat.get_conversation_acp("session_codex_1")["pending"], {"tool": "write_file", "args": {"path": outside}})

    def test_codex_mcp_zerochat_chart_pausa_fallo_y_timeout(self):
        with unittest.mock.patch.dict(os.environ, {"FAKE_CODEX_MODE": "zcchart"}):
            s_chart = self.session(prompt="Gráfico", new_id="session_c_chart")
            zerochat.run_acp(s_chart)
        self.assertEqual(s_chart.status, "completed")
        self.assertEqual(zerochat.get_conversation("session_c_chart")["history"][1]["tool_calls"][0]["function"]["name"], "render_chart")

        with unittest.mock.patch.dict(os.environ, {"FAKE_CODEX_MODE": "zcwait"}):
            s_wait = self.session(prompt="Abre", new_id="session_c_wait")
            zerochat.run_acp(s_wait)
        self.assertEqual((s_wait.status, s_wait.pending), ("needs_input", {"kind": "tool_approval", "text": "browser_session"}))
        self.assertIn("turn/interrupt", [i["method"] for i in self.log_items()])

        req = zerochat._codex_request_handler(str(self.ctx.workspace_dir), zerochat._CodexCollector(None), None, None)
        self.assertEqual(req("mcpServer/elicitation/request", {"serverName": "zerochat", "_meta": {"codex_approval_kind": "mcp_tool_call"}}),
                         {"action": "accept", "content": {}})
        self.assertEqual(req("mcpServer/elicitation/request", {"serverName": "other", "_meta": {"codex_approval_kind": "mcp_tool_call"}}),
                         {"action": "decline"})
        self.assertEqual(req("mcpServer/elicitation/request", {"serverName": "zerochat", "_meta": {}}),
                         {"action": "decline"})

        with unittest.mock.patch.dict(os.environ, {"FAKE_CODEX_MODE": "fail"}):
            s_fail = self.session(prompt="Falla", new_id="session_c_fail")
            zerochat.run_acp(s_fail)
        self.assertEqual((s_fail.status, s_fail.error), ("error", "bad model"))

        with unittest.mock.patch.dict(os.environ, {"FAKE_CODEX_MODE": "hang"}):
            s_to = self.session(prompt="Espera", new_id="session_c_to", timeout_seconds=0.1)
            zerochat.run_acp(s_to)
        self.assertEqual(s_to.status, "limit")

        with unittest.mock.patch.dict(os.environ, {"FAKE_CODEX_MODE": "stuck"}), \
                unittest.mock.patch.object(zerochat, "ACP_CANCEL_GRACE_SECONDS", 0.05):
            s_stuck = self.session(prompt="Colgado", new_id="session_c_stuck", timeout_seconds=0.05)
            zerochat.run_acp(s_stuck)
        self.assertEqual(s_stuck.status, "limit")

    def test_codex_usa_codex_en_path_y_no_node(self):
        zerochat.save_general_profile({"name": "Codex", "settings": {"apiType": "codex-cli", "apiUrl": "codex-cli://local"}})
        with unittest.mock.patch.object(zerochat, "find_node_executable", return_value=None), \
                unittest.mock.patch("shutil.which", return_value="/usr/bin/codex"):
            zerochat.require_run_executable("Codex", for_model=False)
        with unittest.mock.patch.object(zerochat, "find_node_executable", return_value="/usr/bin/node"), \
                unittest.mock.patch("shutil.which", return_value=None):
            with self.assertRaisesRegex(ValueError, "codex is not installed"):
                zerochat.require_run_executable("Codex", for_model=True)

    def test_codex_collector_no_trunca_raw_output_en_on_step_e_ignora_turn_id_ajeno(self):
        events = []
        collector = zerochat._CodexCollector(events.append)
        collector.set_active(True)
        collector.set_turn_id("turn_2")

        # Una notificación tardía de otro turnId no cierra el turno activo ni contamina sus pasos.
        collector.on_notification("turn/completed", {"turn": {"id": "turn_1", "status": "completed"}})
        self.assertFalse(collector.turn_done.is_set())

        long_payload = json.dumps({"success": False, "awaitingApproval": True, "tool": "write_file",
                                   "args": {"path": "out.txt", "content": "x" * 4500}})
        self.assertGreater(len(long_payload), zerochat.ACP_STEP_OUTPUT_MAX)
        item = {
            "id": "call_long",
            "type": "mcpToolCall",
            "server": zerochat.ACP_TOOLS_SERVER,
            "tool": "write_file",
            "arguments": {"path": "out.txt"},
            "status": "completed",
            "result": {"content": [{"type": "text", "text": long_payload}]},
        }
        collector.on_notification("item/completed", {"turnId": "turn_2", "item": item})
        collector.on_notification("item/agentMessage/delta", {"turnId": "turn_2", "itemId": "am1", "delta": "hola"})
        self.assertEqual(len(events), 2)
        self.assertEqual(events[0]["rawOutput"], long_payload)
        self.assertEqual(events[1], {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hola"}})
        self.assertEqual(len(collector.finished_steps()[0]["output"]), zerochat.ACP_STEP_OUTPUT_MAX)

    def test_pausa_de_la_ejecucion_conserva_solo_la_primera_llamada_concurrente(self):
        approval = json.dumps({"awaitingApproval": True, "toolName": "run_command", "arguments": {"command": "x"}})
        question = json.dumps({"askUser": True, "question": "¿Plan?", "options": [{"label": "A"}, {"label": "B"}]})
        for _ in range(200):
            blocked, cancel = {}, threading.Event()
            _, on_step = zerochat._cli_handlers(zerochat.RunSession(), None, cancel, blocked, {"events": 0})
            barrier = threading.Barrier(2)

            def step(call_id, output):
                barrier.wait()
                on_step({"sessionUpdate": "tool_call_update", "toolCallId": call_id, "rawOutput": output})
            threads = [threading.Thread(target=step, args=("a", approval)), threading.Thread(target=step, args=("q", question))]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()
            self.assertTrue(cancel.is_set())
            if blocked["kind"] == "ask_user":
                self.assertEqual((blocked["id"], blocked["tool"], blocked["args"]["question"]), ("q", "ask_user", "¿Plan?"))
            else:
                self.assertEqual((blocked["id"], blocked["tool"], blocked["args"]), ("a", "run_command", {"command": "x"}))

    def test_progreso_en_vivo_cli_acota_bufer_y_espacia_escrituras(self):
        published = []
        clock = [10.0]
        with unittest.mock.patch.object(zerochat.time, "monotonic", side_effect=lambda: clock[0]):
            buf = zerochat._CliProgressBuffer(published.append)
            # El primer texto sale al instante; los siguientes dentro del intervalo se agrupan.
            buf.add_text("hola ")
            buf.add_text("mundo")
            self.assertEqual(published, ["hola"])
            clock[0] = 10.6
            buf.add_text("!")
            self.assertEqual(published, ["hola", "hola mundo!"])
            # Una herramienta sale al instante y separa el texto posterior con salto de línea.
            buf.add_tool("ls")
            buf.add_text("listo")
            clock[0] = 11.2
            buf.add_text(".")
            self.assertEqual(published[-2:], ["hola mundo!\n▸ ls", "hola mundo!\n▸ ls\nlisto."])

        # Borde exacto del búfer rodante: N entra entero, N+1 recorta por delante con "…" dejando N chars.
        n = zerochat.RUN_PROGRESS_TEXT_MAX
        exact = []
        clock = [10.0]
        with unittest.mock.patch.object(zerochat.time, "monotonic", side_effect=lambda: clock[0]):
            buf_exact = zerochat._CliProgressBuffer(exact.append)
            buf_exact.add_text("a" * n)
            self.assertEqual(exact[-1], "a" * n)
            self.assertNotIn("…", exact[-1])
            clock[0] += 1.0
            buf_exact.add_text("b")
        self.assertEqual(len(exact[-1]), n)
        self.assertTrue(exact[-1].startswith("…"))
        self.assertEqual(exact[-1], "…" + ("a" * (n - 2)) + "b")

        # Solo se guardan tarjetas render_chart completadas; las fallidas o de otras herramientas no quedan en el historial.
        steps = [
            {"id": "1", "name": "run_command", "status": "completed", "rawInput": {"CommandLine": "ls"}},
            {"id": "2", "name": "mcp_zerochat_render_chart", "status": "failed", "rawInput": {"type": "pie"}},
            {"id": "3", "name": "mcp_zerochat_render_chart", "status": "completed",
             "rawInput": {"type": "pie", "title": "T", "labels": ["a"], "datasets": [{"data": [1]}], "toolSummary": "g"},
             "output": "{}"},
        ]
        msgs = zerochat._step_messages(steps)
        self.assertEqual([m["role"] for m in msgs], ["assistant", "tool"])
        self.assertEqual(len(msgs[0]["tool_calls"]), 1)
        self.assertEqual(msgs[0]["tool_calls"][0]["function"]["name"], "render_chart")


# Un Claude Code de mentira (stream-json): registra en FAKE_CLAUDE_LOG sus argumentos y lo que recibe y, según
# FAKE_CLAUDE_MODE, pide permiso para un comando, llama a render_chart, falla o espera a que lo interrumpan.
FAKE_CLAUDE = r'''#!/usr/bin/env python3
import json, os, sys, threading
log = open(os.environ["FAKE_CLAUDE_LOG"], "a")
mode = os.environ.get("FAKE_CLAUDE_MODE", "")
args = sys.argv[1:]
log.write(json.dumps({"argv": args}) + "\n"); log.flush()
out_lock = threading.Lock()
answers, interrupted = {}, threading.Event()
def send(msg):
    with out_lock:
        sys.stdout.write(json.dumps(msg) + "\n"); sys.stdout.flush()
resume = args[args.index("--resume") + 1] if "--resume" in args else None
if resume == "missing":
    sys.stderr.write("No conversation found with session ID: missing\n"); sys.stderr.flush()
    send({"type": "result", "subtype": "error_during_execution", "is_error": True, "session_id": "missing", "errors": []})
    sys.exit(1)
session = resume or "sess-new"
MODELS = json.loads(os.environ["FAKE_CLAUDE_MODELS"])
USAGE = {"input_tokens": 1, "cache_read_input_tokens": 1400, "cache_creation_input_tokens": 99, "output_tokens": 4}
def assistant(msg_id, *blocks):
    send({"type": "assistant", "message": {"id": msg_id, "role": "assistant", "content": list(blocks), "usage": USAGE}})
def result(subtype="success", text="hecho fin", **extra):
    send({"type": "result", "subtype": subtype, "is_error": subtype != "success", "session_id": session, "result": text,
          "usage": {"input_tokens": 10, "cache_read_input_tokens": 90, "cache_creation_input_tokens": 7, "output_tokens": 4,
                    "output_tokens_details": {"thinking_tokens": 2}},
          "modelUsage": {"claude-sonnet-5-5": {"contextWindow": 200000}}, **extra})
def ask(tool, tool_input, use_id):
    request_id = "perm-" + use_id
    answers[request_id] = threading.Event()
    send({"type": "control_request", "request_id": request_id, "request": {"subtype": "can_use_tool", "tool_name": tool, "input": tool_input, "tool_use_id": use_id}})
    answers[request_id].wait(10)
    return answers.get(request_id + "_val", {})
def run_turn():
    send({"type": "system", "subtype": "init", "session_id": session, "model": "claude-sonnet-5-5"})
    if mode == "fail":
        result("error_during_execution", None, errors=["bad model"]); return
    if mode == "hang":
        interrupted.wait(10)
        result("error_during_execution", None, terminal_reason="aborted_tools"); return
    if mode == "chart":
        tool, tool_input, output = "mcp__zerochat__render_chart", {"type": "pie", "title": "T", "labels": ["a"], "datasets": [{"data": [1]}]}, json.dumps({"success": True})
    else:
        tool, tool_input, output = "Bash", {"command": os.environ.get("FAKE_CLAUDE_CMD", "ls")}, "ok"
    assistant("msg-1", {"type": "tool_use", "id": "tu1", "name": tool, "input": tool_input})
    reply = ask(tool, tool_input, "tu1")
    if reply.get("behavior") != "allow":
        send({"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu1", "content": reply.get("message", ""), "is_error": True}]}})
        if reply.get("interrupt"):
            result("error_during_execution", None, terminal_reason="aborted_tools"); return
    else:
        send({"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu1", "content": output}]}})
    assistant("msg-2", {"type": "text", "text": "hecho fin"})
    result()
for line in sys.stdin:
    msg = json.loads(line)
    log.write(json.dumps(msg) + "\n"); log.flush()
    if msg.get("type") == "control_request":
        sub = msg["request"].get("subtype")
        if sub == "initialize":
            send({"type": "control_response", "response": {"subtype": "success", "request_id": msg["request_id"], "response": {"models": MODELS}}})
        elif sub == "interrupt":
            interrupted.set()
            send({"type": "control_response", "response": {"subtype": "success", "request_id": msg["request_id"], "response": {}}})
    elif msg.get("type") == "control_response":
        response = msg["response"]
        answers[response["request_id"] + "_val"] = response.get("response") or {}
        answers[response["request_id"]].set()
    elif msg.get("type") == "user":
        threading.Thread(target=run_turn, daemon=True).start()
'''


CLAUDE_TEST_MODELS = [
    {"value": "default", "resolvedModel": "claude-sonnet-5-5", "displayName": "Default", "supportsEffort": True, "supportedEffortLevels": ["low", "medium", "high"]},
    {"value": "sonnet", "resolvedModel": "claude-sonnet-5-5", "displayName": "Sonnet 5.5", "supportsEffort": True, "supportedEffortLevels": ["low", "medium", "high"]},
    {"value": "claude-haiku-4-5", "resolvedModel": "claude-haiku-4-5", "displayName": "Haiku 4.5"},
]


class ClaudeAdapterTest(unittest.TestCase):
    def setUp(self):
        use_data_dir(self)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        fake = self.dir / "claude"
        fake.write_text(FAKE_CLAUDE.replace("#!/usr/bin/env python3", f"#!{sys.executable}", 1), encoding="utf-8")
        fake.chmod(0o755)
        self.log = self.dir / "claude.jsonl"
        (self.dir / "proj").mkdir()
        self.ctx = use_project(self, self.dir / "proj")
        for patcher in (unittest.mock.patch.dict(os.environ, {"FAKE_CLAUDE_LOG": str(self.log), "FAKE_CLAUDE_MODELS": json.dumps(CLAUDE_TEST_MODELS)}),
                        unittest.mock.patch.object(zerochat, "CLAUDE_EXECUTABLE", str(fake))):
            use_patch(self, patcher)

    def session(self, conversation_id=None, new_id="session_claude_1", model="sonnet", **options):
        data = {"settings": {"apiType": "claude-cli", "apiUrl": "claude-cli://local", "model": model}}
        return zerochat.RunSession(profile="Claude", profile_data=data, conversation_id=conversation_id,
                                   new_conversation_id=None if conversation_id else new_id, **options)

    def log_items(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def argvs(self):
        return [item["argv"] for item in self.log_items() if "argv" in item]

    def prompts(self):
        return [item["message"]["content"][0]["text"] for item in self.log_items() if item.get("type") == "user"]

    def test_modelos_por_initialize_y_resolucion_del_esfuerzo(self):
        self.assertEqual(zerochat.list_claude_models(), [
            {"id": "sonnet", "name": "Sonnet 5.5", "reasoningLevels": ["low", "medium", "high"]},
            {"id": "claude-haiku-4-5", "name": "Haiku 4.5"},
        ])
        self.assertNotIn("user", [item.get("type") for item in self.log_items()], "Listar modelos no envía mensajes")
        raw = CLAUDE_TEST_MODELS
        self.assertEqual(zerochat.resolve_claude_effort("sonnet", "high", False, raw), (None, None))
        self.assertEqual(zerochat.resolve_claude_effort("sonnet", "none", True, raw), ("low", None))
        self.assertEqual(zerochat.resolve_claude_effort("claude-sonnet-5-5", "medium", True, raw), ("medium", None))
        effort, warning = zerochat.resolve_claude_effort("sonnet", "xhigh", True, raw)
        self.assertEqual(effort, "high")
        self.assertIn("xhigh", warning)
        effort, warning = zerochat.resolve_claude_effort("claude-haiku-4-5", "high", True, raw)
        self.assertIsNone(effort)
        self.assertIn("does not support", warning)
        with self.assertRaises(zerochat.AcpError):
            zerochat.resolve_claude_effort("inexistente", "low", True, raw)

    def test_las_llamadas_de_claude_se_traducen_a_las_herramientas_de_zerochat(self):
        cwd = str(self.ctx.workspace_dir)
        cases = (
            (("Bash", {"command": "rm -f x"}), ("run_command", {"command": "rm -f x"})),
            (("Write", {"file_path": "/a/b.txt", "content": "x"}), ("write_file", {"path": "/a/b.txt"})),
            (("NotebookEdit", {"notebook_path": "/a/n.ipynb"}), ("write_file", {"path": "/a/n.ipynb"})),
            (("Read", {"file_path": "/etc/hosts"}), ("read_file", {"path": "/etc/hosts"})),
            (("Grep", {"pattern": "x"}), ("read_file", {"path": cwd})),
            (("WebSearch", {"query": "q"}), ("WebSearch", {"query": "q"})),
        )
        for (tool, tool_input), expected in cases:
            self.assertEqual(zerochat.acp_tool(zerochat.claude_tool_call(tool, tool_input, cwd)), expected, tool)
        chart = zerochat.claude_tool_call("mcp__zerochat__render_chart", {"type": "pie"}, cwd)
        self.assertEqual(zerochat.decide_acp_permission(chart, self.ctx), zerochat.ACP_ALLOW)
        # Una llamada kind="other" aprobada una vez solo autoriza sus mismos argumentos.
        fetch_a = zerochat.claude_tool_call("WebFetch", {"url": "https://a.com"}, cwd)
        fetch_b = zerochat.claude_tool_call("WebFetch", {"url": "https://b.com"}, cwd)
        approved_session = self.session(tool_security={"tool_decision": {
            "toolName": "WebFetch", "args": {"url": "https://a.com"}, "decision": "allow_once",
        }})
        self.assertEqual(zerochat.decide_acp_permission(fetch_b, self.ctx, lambda t, a, d: (
            zerochat.ACP_ALLOW if approved_session.take_approved_call(t, a) else zerochat.ACP_DENY
        )), zerochat.ACP_DENY)
        self.assertEqual(zerochat.decide_acp_permission(fetch_a, self.ctx, lambda t, a, d: (
            zerochat.ACP_ALLOW if approved_session.take_approved_call(t, a) else zerochat.ACP_DENY
        )), zerochat.ACP_ALLOW)

    def test_turno_con_comando_permitido_instrucciones_mcp_y_telemetria(self):
        zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": [f"RWX:{self.ctx.workspace_dir}/**"]}, self.ctx)
        session = self.session(prompt="Haz ls", system_data_prompt="Manual claude", agent="ops.claude",
                               launch={"profile": "Claude"}, reasoning="high", reasoning_explicit=True)
        zerochat.run_acp(session)
        self.assertEqual((session.status, session.result), ("completed", {"text": "hecho fin"}))
        self.assertEqual(session.usage, {"model_calls": 2, "prompt_tokens": 107, "completion_tokens": 4,
                                         "cached_tokens": 90, "reasoning_tokens": 2, "estimated": False})
        conv = zerochat.get_conversation("session_claude_1")
        self.assertEqual([m["role"] for m in conv["history"]], ["user", "assistant"])
        stats = conv["history"][1]["stats"]
        self.assertEqual((stats["contextTokens"], stats["contextLimit"], stats["cacheCreationTokens"]), (1500, 200000, 7))
        self.assertTrue(session.step_text.startswith("▸ ls"), f"step_text en vivo inesperado: {session.step_text!r}")
        self.assertEqual(zerochat.get_conversation_acp("session_claude_1"), {"session": "sess-new", "seen": 2})
        argv = self.argvs()[0]
        option = lambda name: argv[argv.index(name) + 1]
        self.assertEqual((option("--model"), option("--effort"), option("--permission-prompt-tool"), option("--setting-sources")),
                         ("sonnet", "high", "stdio", ""))
        self.assertEqual(option("--append-system-prompt"), f"{zerochat.DEFAULT_FORMAT_PROMPT}\n\n---\n\nManual claude")
        self.assertIn("--strict-mcp-config", argv)
        self.assertNotIn("--resume", argv)
        self.assertEqual(list(json.loads(option("--mcp-config"))["mcpServers"]), ["zerochat"])
        self.assertNotIn("AskUserQuestion", option("--tools").split(","))
        # El manual va en el prompt del sistema y no se repite en el mensaje.
        self.assertEqual(self.prompts(), ["Haz ls"])

    def test_continuar_reanuda_la_sesion_y_una_perdida_se_sustituye_por_una_nueva(self):
        zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": [f"RWX:{self.ctx.workspace_dir}/**"]}, self.ctx)
        zerochat.run_acp(self.session(prompt="Primera"))
        zerochat.run_acp(self.session(conversation_id="session_claude_1", prompt="Segunda"))
        self.assertEqual(self.argvs()[-1][self.argvs()[-1].index("--resume") + 1], "sess-new")
        self.assertEqual(self.prompts()[-1], "Segunda")
        zerochat.set_conversation_acp("session_claude_1", {"session": "missing", "seen": 4})
        lost = self.session(conversation_id="session_claude_1", prompt="Tercera")
        zerochat.run_acp(lost)
        self.assertEqual(lost.status, "completed")
        self.assertNotIn("--resume", self.argvs()[-1])
        self.assertIn("User: Primera", self.prompts()[-1])
        self.assertTrue(self.prompts()[-1].endswith("Tercera"))

    def test_un_permiso_que_las_reglas_no_deciden_pausa_y_al_reanudar_se_concede(self):
        with unittest.mock.patch.dict(os.environ, {"FAKE_CLAUDE_CMD": "sudo curl http://x"}):
            paused = self.session(prompt="Descarga x")
            zerochat.run_acp(paused)
            self.assertEqual((paused.status, paused.pending), ("needs_input", {"kind": "tool_approval", "text": "run_command"}))
            self.assertEqual(zerochat.get_conversation_acp("session_claude_1")["pending"], {"tool": "run_command", "args": {"command": "sudo curl http://x"}})
            replies = [item for item in self.log_items() if item.get("type") == "control_response"]
            self.assertEqual((replies[-1]["response"]["response"]["behavior"], replies[-1]["response"]["response"]["interrupt"]), ("deny", True))
            conv = zerochat.get_conversation("session_claude_1")
            zerochat.save_conversation({"id": "session_claude_1", "title": conv["title"]}, conv["history"][:1])
            security = {"tool_decision": {"toolName": "run_command", "args": {"command": "sudo curl http://x"}, "decision": "allow_once"}}
            resumed = self.session(conversation_id="session_claude_1", tool_security=security)
            zerochat.run_acp(resumed)
        self.assertEqual((resumed.status, resumed.result), ("completed", {"text": "hecho fin"}))
        self.assertIn("The user approved this action: run_command sudo curl http://x", self.prompts()[-1])

    def test_una_denegacion_de_las_reglas_sigue_el_turno_sin_interrumpir(self):
        zerochat.ACCESS_CONTROLLER.import_state({"tools": {"run_command": {"policy": "deny"}}}, self.ctx)
        session = self.session(prompt="Haz ls")
        zerochat.run_acp(session)
        self.assertEqual(session.status, "completed")
        reply = [item for item in self.log_items() if item.get("type") == "control_response"][-1]["response"]["response"]
        self.assertEqual((reply["behavior"], reply["interrupt"]), ("deny", False))
        self.assertTrue(session.warnings)

    def test_grafico_fallo_y_plazo(self):
        with unittest.mock.patch.dict(os.environ, {"FAKE_CLAUDE_MODE": "chart"}):
            chart = self.session(prompt="Gráfico", new_id="session_k_chart")
            zerochat.run_acp(chart)
        self.assertEqual(chart.status, "completed")
        self.assertEqual(zerochat.get_conversation("session_k_chart")["history"][1]["tool_calls"][0]["function"]["name"], "render_chart")
        with unittest.mock.patch.dict(os.environ, {"FAKE_CLAUDE_MODE": "fail"}):
            failed = self.session(prompt="Falla", new_id="session_k_fail")
            zerochat.run_acp(failed)
        self.assertEqual(failed.status, "error")
        self.assertIn("bad model", failed.error)
        with unittest.mock.patch.dict(os.environ, {"FAKE_CLAUDE_MODE": "hang"}):
            hung = self.session(prompt="Espera", new_id="session_k_to", timeout_seconds=0.1)
            zerochat.run_acp(hung)
        self.assertEqual(hung.status, "limit")
        self.assertIn("interrupt", [item["request"]["subtype"] for item in self.log_items() if item.get("type") == "control_request"])

    def test_un_modelo_sin_niveles_relanza_sin_esfuerzo_y_avisa(self):
        zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": [f"RWX:{self.ctx.workspace_dir}/**"]}, self.ctx)
        session = self.session(prompt="Haz ls", model="claude-haiku-4-5", reasoning="high", reasoning_explicit=True)
        zerochat.run_acp(session)
        self.assertEqual(session.status, "completed")
        self.assertEqual([("--effort" in argv) for argv in self.argvs()], [True, False])
        self.assertTrue(any("does not support" in warning for warning in session.warnings))


class CopilotAdapterTest(unittest.TestCase):
    """copilot-cli: el agente falso en el papel de `copilot --acp`, con la carpeta de Copilot del usuario simulada."""

    def setUp(self):
        self.data_dir = use_data_dir(self)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        fake = self.dir / "copilot"
        fake.write_text(f"#!{sys.executable}\n" + FAKE_AGENT, encoding="utf-8")
        fake.chmod(0o755)
        self.log = self.dir / "log.jsonl"
        (self.dir / "proj").mkdir()
        self.ctx = use_project(self, self.dir / "proj")
        self.user_home = self.dir / "user-copilot"
        self.user_home.mkdir()
        self.login = {"loggedInUsers": [{"host": "https://github.com", "login": "u", "kind": "githubDotCom"}],
                      "lastLoggedInUser": {"host": "https://github.com", "login": "u"}}
        (self.user_home / "config.json").write_text(
            "// This file is managed automatically.\n" + json.dumps({"trustedFolders": [str(self.ctx.workspace_dir)], **self.login}),
            encoding="utf-8")
        (self.user_home / "permissions-config.json").write_text(json.dumps({"locations": {"x": {}}}), encoding="utf-8")
        for patcher in (unittest.mock.patch.dict(os.environ, {"FAKE_ACP_LOG": str(self.log), "COPILOT_HOME": str(self.user_home)}),
                        unittest.mock.patch.object(zerochat, "COPILOT_EXECUTABLE", str(fake))):
            use_patch(self, patcher)

    def session(self, new_id="session_cp_1", **options):
        data = {"settings": {"apiType": "copilot-cli", "apiUrl": "copilot-cli://local", "model": "auto"}}
        return zerochat.RunSession(profile="Copilot", profile_data=data, new_conversation_id=new_id, **options)

    def log_items(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def test_permiso_de_rutas_de_un_comando_copilot_respeta_la_politica_de_ejecucion(self):
        target = self.dir / "worker"
        (target / "agents").mkdir(parents=True)
        (target / "agents" / "sample.txt").touch()
        command = f'cd "{target}" && cat agents/sample.txt'
        rules = ["RWX:./**", f"R:{target}/**"]
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "cppath", "FAKE_ACP_CMD": command,
                                                  "FAKE_ACP_PATHS": f"{target}, agents/sample.txt"}):
            zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": rules}, self.ctx)
            session = self.session(prompt="Lee el fichero")
            zerochat.run_acp(session)
            self.assertEqual(session.status, "needs_input")
            self.assertEqual(session.pending, {"kind": "tool_approval", "text": "run_command"})
            self.assertEqual(zerochat.get_conversation_acp("session_cp_1")["pending"],
                             {"tool": "run_command", "args": {"command": command}})

            zerochat.ACCESS_CONTROLLER.import_state({"directoryRules": [rules[0], f"RX:{target}/**"]}, self.ctx)
            allowed = self.session(new_id="session_cp_exec", prompt="Lee el fichero")
            zerochat.run_acp(allowed)
            self.assertEqual(allowed.status, "completed")
            self.assertIn("hecho", allowed.result_text)

    def test_el_permiso_de_url_se_distingue_del_comando_y_de_una_herramienta_mcp(self):
        step = {"kind": "execute", "rawInput": {"command": "curl https://a.example"}}
        request = {"kind": "other", "title": "Consultar", "rawInput": {"url": "https://a.example"}}
        call = zerochat.copilot_permission(request, step)
        tool, args = zerochat.acp_tool(call)
        self.assertEqual(tool, zerochat.ACP_UNNAMED_TOOL)
        self.assertEqual((args["command"], args["request"]), ("curl https://a.example", request["rawInput"]))

    def test_su_carpeta_propia_solo_toma_la_cuenta_del_usuario(self):
        home = Path(zerochat.copilot_home())
        self.assertEqual(home, self.data_dir / "copilot")
        self.assertEqual(json.loads((home / "config.json").read_text()), self.login,
                         "Ni carpetas de confianza ni nada más del config.json del usuario")
        self.assertEqual(sorted(path.name for path in home.iterdir()), ["config.json"], "Tampoco sus aprobaciones guardadas")
        # Copilot guarda su propio estado en ese config.json: se conserva al actualizar la cuenta.
        (home / "config.json").write_text(json.dumps({"firstLaunchAt": "t", "loggedInUsers": []}), encoding="utf-8")
        zerochat.copilot_home()
        self.assertEqual(json.loads((home / "config.json").read_text()), {"firstLaunchAt": "t", **self.login})
        self.assertEqual(zerochat.copilot_environment(str(home))["COPILOT_HOME"], str(home))

    def test_modelos_sin_repetidos_de_session_new_con_la_cuenta_y_sin_modelos_un_error(self):
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "models"}):
            self.assertEqual(zerochat.list_cli_models("copilot-cli"), [{"id": "auto", "name": "Auto"}, {"id": "gpt-6", "name": "GPT-6"}])
        new = next(item for item in self.log_items() if item["method"] == "session/new")
        self.assertEqual(json.loads(new["copilotConfig"]), self.login, "La consulta usa una carpeta temporal con la cuenta")
        self.assertFalse((self.data_dir / "copilot").exists(), "Consultar modelos no deja sesiones en la carpeta de ZeroChat")
        with self.assertRaises(zerochat.AcpError):
            zerochat.list_copilot_models()

    def test_la_orden_lleva_el_aislamiento_y_omite_las_instrucciones_del_repo_solo_en_modo_proyecto(self):
        (self.ctx.workspace_dir / ".zerochat").mkdir()
        (self.ctx.workspace_dir / ".zerochat" / "task.py").write_text("# ok\n", encoding="utf-8")
        (self.ctx.workspace_dir / "AGENTS.md").write_text("# Reglas\n", encoding="utf-8")
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_CMD": "ls"}):
            zerochat.run_acp(self.session(prompt="Con proyecto", new_id="session_cp_on", reasoning="ultra", reasoning_explicit=True))
            zerochat.run_acp(self.session(prompt="Sin proyecto", new_id="session_cp_off", project_mode=False))
        argv_on, argv_off = [item["argv"] for item in self.log_items() if item["method"] == "initialize"]
        isolation = ["--acp", "--no-auto-update", "--disable-builtin-mcps", "--no-ask-user", "--disallow-temp-dir"]
        self.assertEqual(argv_on, [*isolation, "--no-custom-instructions", "--reasoning-effort", "max"])
        self.assertEqual(argv_off, isolation, "Sin el bloque de proyecto, Copilot lee AGENTS.md por su cuenta")
        self.assertEqual([item["params"]["modelId"] for item in self.log_items() if item["method"] == "session/set_model"], ["auto", "auto"])

    def test_sus_herramientas_mcp_sin_nombre_se_reconocen_por_el_permiso_y_solo_las_de_tipo_other(self):
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "cpchart"}):
            chart = self.session(prompt="Haz un gráfico")
            zerochat.run_acp(chart)
        self.assertEqual(chart.status, "completed")
        call = zerochat.get_conversation("session_cp_1")["history"][1]["tool_calls"][0]
        self.assertEqual(call["function"]["name"], "render_chart")
        with unittest.mock.patch.dict(os.environ, {"FAKE_ACP_MODE": "cpask"}):
            asked = self.session(prompt="Elige plan", new_id="session_cp_ask")
            zerochat.run_acp(asked)
        self.assertEqual((asked.status, asked.pending), ("needs_input", {"kind": "ask_user", "text": "¿Qué plan?"}))
        name = zerochat.copilot_tool_name
        self.assertEqual((name({"kind": "other", "title": "zerochat-ask_user"}), name({"kind": "other", "title": "ask_user"})),
                         ("mcp_zerochat_ask_user", "mcp_zerochat_ask_user"))
        self.assertIsNone(name({"kind": "other", "title": "Lo que describe el modelo"}))
        self.assertIsNone(name({"kind": "execute", "title": "zerochat-run_command"}), "Un comando nunca pasa por herramienta de ZeroChat")


class TermuxCliSupportTest(unittest.TestCase):
    """Detección de Termux/HOME, respaldo ~/.local/bin y puente de agy en Termux de Google Play (M127)."""

    def setUp(self):
        use_data_dir(self)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name).resolve()
        (self.dir / "proj").mkdir()
        self.ctx = use_project(self, self.dir / "proj")

    def test_termux_home_deriva_de_prefix_si_home_falta_o_es_raiz(self):
        multi_prefix = "/data/user/10/com.termux/files/usr"
        with unittest.mock.patch.dict(os.environ, {"PREFIX": multi_prefix, "HOME": "/"}, clear=False):
            self.assertEqual(zerochat.get_termux_prefix(), multi_prefix)
            self.assertTrue(zerochat.is_termux_environment())
            self.assertEqual(zerochat.get_user_home(), Path("/data/user/10/com.termux/files/home"))
        with unittest.mock.patch.dict(os.environ, {"PREFIX": multi_prefix, "HOME": ""}, clear=False):
            self.assertEqual(zerochat.get_user_home(), Path("/data/user/10/com.termux/files/home"))
        with unittest.mock.patch.dict(os.environ, {"PREFIX": multi_prefix, "HOME": "/data/user/10/com.termux/files/home"}, clear=False):
            self.assertEqual(zerochat.get_user_home(), Path("/data/user/10/com.termux/files/home"))

    @unittest.skipIf(os.name == "nt", "Respaldo ~/.local/bin específico de POSIX")
    def test_resolve_executable_y_path_incluyen_local_bin_para_todos_los_perfiles_cli(self):
        fake_home = self.dir / "home"
        local_bin = fake_home / ".local" / "bin"
        local_bin.mkdir(parents=True)
        for exe in ("agy", "codex", "claude", "copilot"):
            binary = local_bin / exe
            binary.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            binary.chmod(0o755)
        empty_bin = self.dir / "empty-bin"
        empty_bin.mkdir()
        with unittest.mock.patch.dict(os.environ, {"HOME": str(fake_home), "PATH": str(empty_bin)}, clear=False), \
                unittest.mock.patch.object(zerochat, "get_termux_prefix", return_value=None):
            for exe in ("agy", "codex", "claude", "copilot"):
                self.assertEqual(zerochat.resolve_executable(exe), str(local_bin / exe))
            self.assertIn(str(local_bin), zerochat.with_user_local_bin(str(empty_bin)).split(os.pathsep))
            self.assertEqual(zerochat.acp_environment()["PATH"].split(os.pathsep)[-1], str(local_bin))
            zerochat.save_general_profile({"name": "AgyLocal", "settings": {"apiType": "agy-cli", "apiUrl": "agy-cli://local"}})
            zerochat.require_run_executable("AgyLocal", for_model=False)
            self.assertEqual(zerochat.agy_command()[0], str(local_bin / "agy"))
            self.assertEqual(zerochat.codex_command()[0], str(local_bin / "codex"))
            self.assertEqual(zerochat.claude_command()[0], str(local_bin / "claude"))
            self.assertEqual(zerochat.copilot_command()[0], str(local_bin / "copilot"))

    @unittest.skipIf(os.name == "nt", "Puente linker64 específico de Android/Termux")
    def test_acp_tools_server_en_termux_usa_linker_y_sanea_entorno_bionic(self):
        termux_root = self.dir / "termux"
        prefix = termux_root / "usr"
        lib_dir = prefix / "lib"
        home_dir = termux_root / "home"
        local_bin = home_dir / ".local" / "bin"
        for folder in (lib_dir, prefix / "bin", local_bin):
            folder.mkdir(parents=True)
        (lib_dir / "libtermux-exec.so").write_bytes(b"\x7fELF")
        fake_linker = self.dir / "linker64"
        fake_linker.write_bytes(b"\x7fELF")
        fake_python = self.dir / "python3"
        fake_python.write_bytes(b"\x7fELF")

        with unittest.mock.patch.dict(os.environ, {
            "TERMUX_VERSION": "0.118",
            "PREFIX": str(prefix),
            "HOME": str(home_dir),
            "LD_PRELOAD": "",
            "LD_LIBRARY_PATH": f"{prefix}/glibc/lib:/extra/lib",
            "PATH": "/usr/bin",
        }, clear=False), \
                unittest.mock.patch.object(zerochat, "zerochat_child_command", return_value=[str(fake_python), "-c", "pass"]), \
                unittest.mock.patch.object(zerochat, "_ANDROID_LINKERS_64", (str(fake_linker),)), \
                unittest.mock.patch.object(zerochat, "_termux_system_linker", return_value=str(fake_linker)):
            server = zerochat.acp_tools_server(str(self.ctx.workspace_dir), shell_tools=True)

        self.assertEqual(server["command"], str(fake_linker))
        self.assertEqual(server["args"][:2], [str(fake_python), "-c"])
        env_map = {item["name"]: item["value"] for item in server["env"]}
        self.assertEqual(env_map["LD_PRELOAD"], f"{lib_dir}/libtermux-exec.so")
        self.assertEqual(env_map["LD_LIBRARY_PATH"], f"{lib_dir}:/extra/lib")
        self.assertNotIn("glibc", env_map["LD_LIBRARY_PATH"])
        self.assertEqual(env_map["TERMUX_EXEC__PROC_SELF_EXE"], str(fake_python))
        self.assertIn(str(local_bin), env_map["PATH"].split(os.pathsep))
        cfg = json.loads(env_map[zerochat.ACP_TOOLS_ENV])
        self.assertTrue(cfg["shellTools"])

    def test_agy_en_termux_ofrece_run_command_bajo_permisos_y_marca_entorno_acp(self):
        server = zerochat.AcpToolServer({"project": str(self.ctx.workspace_dir), "shellTools": True})
        names = [tool["name"] for tool in server.tools()]
        self.assertIn("run_command", names)
        self.assertIn("check_command", names)
        # Sigue gobernado por ACCESS_CONTROLLER: un comando fuera de reglas devuelve awaitingApproval.
        out = io.StringIO()
        server.out = out
        req = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": "run_command", "arguments": {"command": "sudo ls"}}}
        server.serve(io.StringIO(json.dumps(req) + "\n"))
        waiting = zerochat.awaiting_approval_of(json.loads(out.getvalue())["result"]["content"][0]["text"])
        self.assertEqual(waiting["toolName"], "run_command")

        # Si run_command se desactiva en el proyecto, ni se ofrece ni se añade la nota.
        zerochat.save_project_environment(self.ctx.key, {"enabledTools": {"run_command": False}})
        self.assertNotIn("run_command", [tool["name"] for tool in zerochat.AcpToolServer(
            {"project": str(self.ctx.workspace_dir), "shellTools": True}).tools()])

        session = zerochat.RunSession(
            profile="Agy",
            profile_data={"settings": {"apiType": "agy-cli", "apiUrl": "agy-cli://local"}},
            new_conversation_id="session_termux_note",
            project_mode=False,
        )
        with unittest.mock.patch.object(zerochat, "is_termux_environment", return_value=True):
            inst_off, _ = zerochat._system_instructions(session, self.ctx, zerochat.CLI_ADAPTERS[zerochat.AGY_CLI_TYPE])
            self.assertNotIn(zerochat.AGY_TERMUX_COMMAND_NOTE, inst_off)
            zerochat.save_project_environment(self.ctx.key, {"enabledTools": {}})
            inst_on, _ = zerochat._system_instructions(session, self.ctx, zerochat.CLI_ADAPTERS[zerochat.AGY_CLI_TYPE])
            self.assertIn(zerochat.AGY_TERMUX_COMMAND_NOTE, inst_on)
            inst_claude, _ = zerochat._system_instructions(session, self.ctx, zerochat.CLI_ADAPTERS[zerochat.CLAUDE_CLI_TYPE])
            self.assertNotIn(zerochat.AGY_TERMUX_COMMAND_NOTE, inst_claude)

        captured_env = {}
        def fake_run_acp_turn(_cmd, _req, *, env, **_kw):
            captured_env.update(env)
            return zerochat.AcpTurn(text="ok", stop_reason="end_turn", session_id="s1")

        req_obj = zerochat.CliTurnRequest(
            task="hi", cwd=str(self.ctx.workspace_dir), model=None, reasoning=None, reasoning_explicit=False,
            session_id=None, preamble=None, instructions="", project_rules=False, timeout=None, cancel=None,
            on_permission=None, on_step=None, mcp_servers=[],
        )
        with unittest.mock.patch.object(zerochat, "run_acp_turn", side_effect=fake_run_acp_turn):
            zerochat.run_agy_turn(req_obj)
        self.assertEqual(captured_env.get(zerochat.AGY_ZEROCHAT_ACP_ENV), "1")

    def test_decide_acp_permission_en_termux_deniega_shell_nativo_sin_preguntar(self):
        ask = unittest.mock.Mock(return_value=zerochat.ACP_ALLOW)
        on_deny = unittest.mock.Mock()
        for cmd in ("git status", "sudo ls"):
            verdict = zerochat.decide_acp_permission(
                {"kind": "execute", "rawInput": {"CommandLine": cmd}},
                self.ctx, ask, on_deny=on_deny, deny_native_shell=True,
            )
            self.assertEqual(verdict, zerochat.ACP_DENY)
        ask.assert_not_called()
        on_deny.assert_not_called()

        # La herramienta MCP de ZeroChat sigue pasando para evaluarse dentro de acp_tools.py.
        self.assertEqual(
            zerochat.decide_acp_permission(
                {"name": "mcp_zerochat_run_command", "kind": "other"},
                self.ctx, ask, on_deny=on_deny, deny_native_shell=True,
            ),
            zerochat.ACP_ALLOW,
        )
        # Con _cli_handlers, denegar el shell nativo no pausa el turno ni añade avisos al usuario.
        session = zerochat.RunSession(prompt="hi")
        cancel = threading.Event()
        blocked: dict = {}
        on_permission, _ = zerochat._cli_handlers(session, self.ctx, cancel, blocked, {"events": 0}, deny_native_shell=True)
        self.assertEqual(on_permission({"kind": "execute", "rawInput": {"CommandLine": "sudo ls"}}), zerochat.ACP_DENY)
        self.assertFalse(cancel.is_set())
        self.assertEqual(blocked, {})
        self.assertEqual(session.warnings, [])

    def test_servidor_interactivo_en_termux_activa_keep_server_por_defecto_y_run_mode_no(self):
        args = zerochat.build_parser().parse_args(["--no-browser"])
        dummy_server = unittest.mock.Mock()
        for session, expected_exit_on_close in ((None, False), (zerochat.RunSession(prompt="hola"), True)):
            with self.subTest(run_mode=session is not None), \
                    unittest.mock.patch.object(zerochat, "is_termux_environment", return_value=True), \
                    unittest.mock.patch.object(zerochat, "prepare_environment"), \
                    unittest.mock.patch.object(zerochat, "current_session_token", return_value="tok"), \
                    unittest.mock.patch.object(zerochat, "open_server", return_value=dummy_server), \
                    unittest.mock.patch.object(zerochat, "print_header"), \
                    unittest.mock.patch.object(zerochat.GLOBAL_MCP_MANAGER, "start_catalog_refresh"), \
                    unittest.mock.patch.object(zerochat, "start_interface"), \
                    unittest.mock.patch.object(zerochat, "start_heartbeat_watchdog") as watchdog, \
                    unittest.mock.patch.object(zerochat, "install_signal_handlers"), \
                    unittest.mock.patch.object(zerochat, "serve"), \
                    unittest.mock.patch.object(zerochat, "set_exit_on_close") as set_exit:
                zerochat._start(zerochat.build_parser(), args, session)
                set_exit.assert_called_once_with(expected_exit_on_close)
                self.assertEqual(watchdog.called, expected_exit_on_close)
