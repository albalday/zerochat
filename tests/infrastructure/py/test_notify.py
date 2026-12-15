"""Pruebas de notificaciones ntfy: almacenamiento ofuscado, RPC, CLI --notify, --run-file y respuesta silenciosa."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from email.header import decode_header
import threading
import unittest
from urllib.parse import parse_qs, urlsplit

from backend import use_data_dir, zerochat


class _RecordingNtfyServer:
    """Servidor HTTP local que simula un endpoint ntfy y registra las peticiones recibidas."""

    def __init__(self):
        self.requests: list[dict] = []
        records = self.requests

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length).decode("utf-8", errors="replace")
                records.append({
                    "path": self.path,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "body": body,
                })
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, _format, *_args):
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}/zerochat-test"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def _decode_rfc2047(value: str) -> str:
    return "".join(
        part.decode(enc or "utf-8") if isinstance(part, bytes) else part
        for part, enc in decode_header(value)
    )


class NotifyTest(unittest.TestCase):
    def setUp(self):
        self.data_dir = use_data_dir(self)
        self.proj_dir = self.data_dir / "proj"
        self.proj_dir.mkdir(parents=True)
        self.ctx = zerochat.SecurityContext(self.proj_dir.resolve())
        self.ntfy = _RecordingNtfyServer()
        self.addCleanup(self.ntfy.close)

    def test_rpc_settings_obfuscation_validation_and_bounds(self):
        res, err, _ = zerochat.dispatch_local("zerochat/notify/get", {}, self.ctx)
        self.assertIsNone(err)
        self.assertFalse(res["configured"])
        self.assertFalse(res["hasToken"])
        self.assertEqual(res["publicUrl"], "")
        self.assertEqual(res["defaultPublicUrl"], zerochat.DEFAULT_UI_URL)

        # Guardar URL, token y URL pública; nunca se devuelven los secretos.
        res, err, _ = zerochat.dispatch_local(
            "zerochat/notify/set",
            {"ntfyUrl": self.ntfy.url, "token": "tk_secret_123", "publicUrl": "https://chat.example.com/"},
            self.ctx,
        )
        self.assertIsNone(err)
        self.assertTrue(res["configured"])
        self.assertTrue(res["hasToken"])
        self.assertEqual(res["publicUrl"], "https://chat.example.com/")
        self.assertNotIn("zerochat-test", str(res))
        self.assertNotIn("tk_secret_123", str(res))

        # Almacenado ofuscado en SQLite.
        with zerochat.open_storage() as conn:
            row = conn.execute("SELECT value FROM secrets WHERE name = ?;", (zerochat.NTFY_URL_SECRET_KEY,)).fetchone()
            self.assertIsNotNone(row)
            self.assertTrue(row["value"].startswith("zc1:"))
            self.assertNotIn("zerochat-test", row["value"])

        # Actualizar solo publicUrl conserva URL y token.
        res, err, _ = zerochat.dispatch_local("zerochat/notify/set", {"publicUrl": ""}, self.ctx)
        self.assertIsNone(err)
        self.assertTrue(res["configured"])
        self.assertTrue(res["hasToken"])
        self.assertEqual(res["publicUrl"], "")

        # Probar envío real por RPC.
        res, err, _ = zerochat.dispatch_local("zerochat/notify/test", {}, self.ctx)
        self.assertIsNone(err)
        self.assertEqual(res, {"sent": True})
        self.assertEqual(len(self.ntfy.requests), 1)
        self.assertEqual(self.ntfy.requests[0]["headers"].get("authorization"), "Bearer tk_secret_123")

        # Borrar token y URL.
        res, err, _ = zerochat.dispatch_local("zerochat/notify/set", {"token": "", "ntfyUrl": ""}, self.ctx)
        self.assertIsNone(err)
        self.assertFalse(res["configured"])
        self.assertFalse(res["hasToken"])

        # Validaciones y borde exacto de longitud (N y N+1).
        for bad_url in ("ftp://ntfy.sh/topic", "not-a-url", "https://ntfy.sh/a\nb"):
            _, err, _ = zerochat.dispatch_local("zerochat/notify/set", {"ntfyUrl": bad_url}, self.ctx)
            self.assertIsNotNone(err)
        prefix = "https://ntfy.sh/"
        exact_url = prefix + "a" * (zerochat.NOTIFY_URL_MAX_LENGTH - len(prefix))
        _, err, _ = zerochat.dispatch_local("zerochat/notify/set", {"ntfyUrl": exact_url}, self.ctx)
        self.assertIsNone(err)
        _, err, _ = zerochat.dispatch_local("zerochat/notify/set", {"ntfyUrl": exact_url + "x"}, self.ctx)
        self.assertIsNotNone(err)

    def test_runner_cannot_access_notify_rpc(self):
        runner = zerochat.TokenGrant(token="t", kind="runner", date="2026-12-15", created_at=0, run_id="r", conversation_id="c")
        remote = zerochat.TokenGrant(token="t", kind="remote", date="2026-12-15", created_at=0)
        for method in ("zerochat/notify/get", "zerochat/notify/set", "zerochat/notify/test"):
            self.assertFalse(runner.allows(method, {}))
            self.assertTrue(remote.allows(method, {}))

    def test_send_ntfy_headers_utf8_and_truncation_bounds(self):
        zerochat.save_notify_settings({"ntfyUrl": self.ntfy.url, "token": "tk_abc"})
        # Borde exacto N (sin truncar)
        exact_msg = "m" * zerochat.NOTIFY_MESSAGE_MAX_CHARS
        exact_title = "t" * zerochat.NOTIFY_TITLE_MAX_CHARS
        zerochat.send_ntfy(exact_msg, title=exact_title, priority="high", click="https://chat.example.com/?chat=s1")
        req = self.ntfy.requests[-1]
        self.assertEqual(req["body"], exact_msg)
        self.assertEqual(req["headers"]["title"], exact_title)
        self.assertEqual(req["headers"]["priority"], "high")
        self.assertEqual(req["headers"]["click"], "https://chat.example.com/?chat=s1")

        # Borde N+1 (truncado con …) y título con UTF-8
        zerochat.send_ntfy(exact_msg + "X", title="Revisión " + "á" * zerochat.NOTIFY_TITLE_MAX_CHARS)
        req = self.ntfy.requests[-1]
        self.assertEqual(len(req["body"]), zerochat.NOTIFY_MESSAGE_MAX_CHARS)
        self.assertTrue(req["body"].endswith("…"))
        decoded_title = _decode_rfc2047(req["headers"]["title"])
        self.assertEqual(len(decoded_title), zerochat.NOTIFY_TITLE_MAX_CHARS)
        self.assertTrue(decoded_title.endswith("…"))

    def test_build_conversation_url(self):
        url = zerochat.build_conversation_url("session_123", str(self.proj_dir))
        parts = urlsplit(url)
        qs = parse_qs(parts.query)
        self.assertEqual(qs["chat"], ["session_123"])
        self.assertEqual(qs["project"], [str(self.proj_dir)])

        general_url = zerochat.build_conversation_url("session_123", "", public_url="https://mi.zerochat.local/app")
        self.assertEqual(general_url, "https://mi.zerochat.local/app?chat=session_123")
        self.assertIsNone(zerochat.build_conversation_url(None, str(self.proj_dir)))

    def test_run_file_and_inline_launch_notify_validation(self):
        raw = b"---\nagent: watch\nnotify: attention\n---\n<!-- prompt -->\ncheck\n"
        parsed = zerochat.parse_run_request(raw)
        self.assertEqual(parsed["notify"], "attention")
        self.assertIn("notify", zerochat.RUN_LAUNCH_KEYS)
        roundtrip = zerochat.parse_run_request(zerochat.format_run_request(parsed).encode("utf-8"))
        self.assertEqual(roundtrip["notify"], "attention")

        with self.assertRaises(ValueError):
            zerochat.parse_run_request(b"---\nagent: watch\nnotify: invalid\n---\n<!-- prompt -->\ncheck\n")

        with self.assertRaises(ValueError) as ctx:
            zerochat._inline_request({"agent": "watch", "notify": "bad"}, "check")
        self.assertIn("notify must be one of", str(ctx.exception))

    def test_notify_run_outcome_modes_and_silent_answer(self):
        zerochat.save_notify_settings({"ntfyUrl": self.ntfy.url, "publicUrl": "https://zc.example/zerochat.html"})
        prev_dir = zerochat.project_context().workspace_dir
        zerochat.set_default_project_dir(self.proj_dir)
        self.addCleanup(zerochat.set_default_project_dir, prev_dir)

        def make_session(notify_mode: str, *, result: dict | None = None, error: str | None = None):
            s = zerochat.RunSession(
                prompt="hi",
                profile="local",
                conversation_id="session_abc",
                agent="watcher",
                notify=notify_mode,
                persist_state=False,
            )
            s.state_conversation_id = "session_abc"
            s.result = result
            s.error = error
            return s

        # never -> nunca notifica
        zerochat._notify_run_outcome(make_session("never", result={"error": "boom"}), zerochat.RUN_EXIT_ERROR, None)
        self.assertEqual(len(self.ntfy.requests), 0)

        # attention -> no notifica completed, sí notifica error, limit y needs_input
        zerochat._notify_run_outcome(make_session("attention", result={"text": "All good"}), zerochat.RUN_EXIT_DONE, "All good")
        self.assertEqual(len(self.ntfy.requests), 0)

        zerochat._notify_run_outcome(make_session("attention", result={"error": "API down"}), zerochat.RUN_EXIT_ERROR, None)
        self.assertEqual(len(self.ntfy.requests), 1)
        self.assertEqual(self.ntfy.requests[-1]["headers"]["priority"], "high")
        self.assertIn("chat=session_abc", self.ntfy.requests[-1]["headers"]["click"])
        self.assertIn("API down", self.ntfy.requests[-1]["body"])

        zerochat._notify_run_outcome(make_session("attention", result={"limit": "maxSteps reached"}), zerochat.RUN_EXIT_LIMIT, None)
        self.assertEqual(len(self.ntfy.requests), 2)
        self.assertIn("maxSteps reached", self.ntfy.requests[-1]["body"])

        zerochat._notify_run_outcome(
            make_session("attention", result={"needs_input": {"kind": "ask_user", "text": "Proceed?"}}),
            zerochat.RUN_EXIT_NEEDS_INPUT,
            "Proceed?",
        )
        self.assertEqual(len(self.ntfy.requests), 3)
        self.assertIn("Proceed?", self.ntfy.requests[-1]["body"])

        # always -> notifica completed salvo respuesta silenciosa NO_REPLY
        zerochat._notify_run_outcome(make_session("always", result={"text": "NO_REPLY\n"}), zerochat.RUN_EXIT_DONE, "NO_REPLY\n")
        self.assertEqual(len(self.ntfy.requests), 3)

        zerochat._notify_run_outcome(make_session("always", result={"text": "New alert"}), zerochat.RUN_EXIT_DONE, "New alert")
        self.assertEqual(len(self.ntfy.requests), 4)
        self.assertEqual(self.ntfy.requests[-1]["headers"]["priority"], "default")
        self.assertEqual(self.ntfy.requests[-1]["body"], "New alert")

    def test_cli_notify_flag(self):
        zerochat.save_notify_settings({"ntfyUrl": self.ntfy.url})
        parser = zerochat.build_parser()
        args = parser.parse_args([
            "--notify", "Hola desde CLI",
            "--notify-title", "Aviso",
            "--notify-priority", "urgent",
            "--notify-click", "https://zc.example/?chat=s1",
        ])
        self.assertTrue(zerochat._handle_cli_notify(parser, args))
        req = self.ntfy.requests[-1]
        self.assertEqual(req["body"], "Hola desde CLI")
        self.assertEqual(req["headers"]["title"], "Aviso")
        self.assertEqual(req["headers"]["priority"], "urgent")
        self.assertEqual(req["headers"]["click"], "https://zc.example/?chat=s1")

        # Combinaciones inválidas salen con RUN_EXIT_ARGS
        with self.assertRaises(SystemExit) as exc:
            zerochat._handle_cli_notify(parser, parser.parse_args(["--notify-title", "Solo título"]))
        self.assertEqual(exc.exception.code, zerochat.RUN_EXIT_ARGS)

        with self.assertRaises(SystemExit) as exc:
            zerochat._handle_cli_notify(parser, parser.parse_args(["--notify", "hola", "--prompt", "hola"]))
        self.assertEqual(exc.exception.code, zerochat.RUN_EXIT_ARGS)


if __name__ == "__main__":
    unittest.main()
