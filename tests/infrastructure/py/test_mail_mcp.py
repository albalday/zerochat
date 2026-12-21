import email.message
import email.policy
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from backend import ZEROCHAT_PY, use_data_dir, zerochat


REPO_ROOT = ZEROCHAT_PY.parent
MAIL_DIR = REPO_ROOT / "services" / "mail"
MAIL_SERVER_PATH = MAIL_DIR / "mail_mcp_server.py"

_spec = importlib.util.spec_from_file_location("mail_mcp_server", MAIL_SERVER_PATH)
assert _spec is not None and _spec.loader is not None
mail_mcp = importlib.util.module_from_spec(_spec)
sys.modules["mail_mcp_server"] = mail_mcp
_spec.loader.exec_module(mail_mcp)


class MailMcpCatalogTest(unittest.TestCase):
    def test_service_json_y_manifest_declaran_secretos_y_send_desactivado(self):
        definition = json.loads((MAIL_DIR / "service.json").read_text(encoding="utf-8"))
        self.assertEqual(definition["id"], "mail")
        self.assertEqual([(o["id"], o["type"], o.get("required")) for o in definition["options"]],
                         [("MAIL_IMAP_HOST", "text", True), ("MAIL_USER", "text", True)])
        self.assertEqual([s["name"] for s in zerochat.service_secrets(definition)], ["MAIL_PASSWORD"])
        self.assertNotIn("${secret:", json.dumps(definition["launch"]["args"]))
        self.assertEqual(definition["launch"]["env"]["MAIL_IMAP_HOST"], "${option:MAIL_IMAP_HOST}")
        self.assertEqual(definition["launch"]["env"]["MAIL_USER"], "${option:MAIL_USER}")
        self.assertEqual(definition["launch"]["env"]["MAIL_PASSWORD"], "${secret:MAIL_PASSWORD}")
        self.assertFalse(zerochat.service_tool_settings(definition, "send_email")["enabledByDefault"])
        self.assertTrue(zerochat.service_tool_settings(definition, "read_message")["enabledByDefault"])

        manifest = json.loads((REPO_ROOT / "services" / "manifest.json").read_text(encoding="utf-8"))
        self.assertIn("mail", manifest["services"])
        self.assertIn("mail_mcp_server.py", manifest["services"]["mail"]["files"])


class MailMcpConfigAndParsingTest(unittest.TestCase):
    def test_parse_mail_config_deduce_smtp_y_valida_formato(self):
        gmail = mail_mcp.parse_mail_config({"MAIL_IMAP_HOST": "imap.gmail.com", "MAIL_USER": "a@gmail.com", "MAIL_PASSWORD": "pw"})
        self.assertEqual((gmail["imap_host"], gmail["imap_port"], gmail["smtp_host"], gmail["smtp_port"]),
                         ("imap.gmail.com", 993, "smtp.gmail.com", 465))

        outlook = mail_mcp.parse_mail_config({"MAIL_IMAP_HOST": "outlook.office365.com", "MAIL_USER": "a@outlook.com", "MAIL_PASSWORD": "pw"})
        self.assertEqual((outlook["smtp_host"], outlook["smtp_port"]), ("smtp.office365.com", 587))

        custom = mail_mcp.parse_mail_config({"MAIL_IMAP_HOST": "imap.corp.local:1993|smtp.corp.local:587", "MAIL_USER": "u", "MAIL_PASSWORD": "p"})
        self.assertEqual((custom["imap_host"], custom["imap_port"], custom["smtp_host"], custom["smtp_port"]),
                         ("imap.corp.local", 1993, "smtp.corp.local", 587))

        for bad in (
            {"MAIL_IMAP_HOST": "", "MAIL_USER": "u", "MAIL_PASSWORD": "p"},
            {"MAIL_IMAP_HOST": "imap.gmail.com:99999", "MAIL_USER": "u", "MAIL_PASSWORD": "p"},
            {"MAIL_IMAP_HOST": "bad host", "MAIL_USER": "u", "MAIL_PASSWORD": "p"},
        ):
            with self.assertRaises(ValueError):
                mail_mcp.parse_mail_config(bad)

    def test_truncate_body_borde_exacto_y_extraccion_html_con_adjuntos(self):
        limit = mail_mcp.MAX_BODY_CHARS
        exact, trunc_n = mail_mcp.truncate_body("a" * limit)
        over, trunc_n1 = mail_mcp.truncate_body("a" * (limit + 1))
        self.assertEqual((len(exact), trunc_n), (limit, False))
        self.assertTrue(trunc_n1)
        self.assertTrue(over.startswith("a" * limit))
        self.assertIn(f"Truncado a {limit}", over)

        msg = email.message.EmailMessage()
        msg["Subject"] = "=?utf-8?q?Informe_t=C3=A9cnico?="
        msg.set_content("<script>alert(1)</script><p>Hola <b>mundo</b></p>", subtype="html")
        msg.add_attachment(b"%PDF-1.4...", maintype="application", subtype="pdf", filename="factura.pdf")

        body, attachments, truncated, att_truncated = mail_mcp._extract_body_and_attachments(msg)
        self.assertFalse(truncated)
        self.assertFalse(att_truncated)
        self.assertEqual(body, "Hola mundo")
        self.assertNotIn("alert", body)
        self.assertEqual(attachments, [{"filename": "factura.pdf", "content_type": "application/pdf", "size_bytes": 11}])
        self.assertEqual(mail_mcp._decode_mime_header(msg["Subject"]), "Informe técnico")


class MailMcpOperationsTest(unittest.TestCase):
    CFG = {"imap_host": "imap.gmail.com", "imap_port": 993, "smtp_host": "smtp.gmail.com", "smtp_port": 465,
           "user": "bot@gmail.com", "password": "app-password"}

    def test_search_read_y_create_draft_por_imap(self):
        sample = email.message.EmailMessage()
        sample["From"] = "Alice <alice@example.com>"
        sample["To"] = "bot@gmail.com"
        sample["Subject"] = "Alerta diaria"
        sample["Date"] = "Thu, 19 Nov 2026 10:00:00 +0100"
        sample["Message-ID"] = "<orig-42@example.com>"
        sample.set_content("Todo en orden en el servidor.")

        conn = MagicMock()
        conn.list.return_value = ("OK", [b'(\\HasNoChildren) "/" "INBOX"', b'(\\Drafts) "/" "[Gmail]/Drafts"'])
        conn.select.return_value = ("OK", [b"1"])
        conn.uid.side_effect = [
            ("OK", [b"10 42"]),
            ("OK", [(b"1 (UID 42 FLAGS (\\Seen))", b"From: Alice <alice@example.com>\r\nSubject: Alerta diaria\r\nDate: Thu, 19 Nov 2026 10:00:00 +0100\r\n")]),
            ("OK", [(b"1 (UID 42 BODY[] {100})", sample.as_bytes())]),
            ("OK", [(b"1 (UID 42)", b"Message-ID: <orig-42@example.com>\r\nReferences: <r1@example.com>\r\n\t<r2@example.com>\r\n")]),
        ]
        conn.append.return_value = ("OK", [b"[APPENDUID 1 99]"])

        with patch.object(mail_mcp, "_open_imap", return_value=conn):
            search_res = mail_mcp.tool_search_messages(self.CFG, {"unseen_only": True, "since_days": 7, "limit": 5})
            self.assertEqual(search_res["total_matched"], 2)
            self.assertEqual(search_res["messages"][0]["uid"], "42")
            self.assertTrue(search_res["messages"][0]["seen"])

            read_res = mail_mcp.tool_read_message(self.CFG, {"uid": "42"})
            self.assertEqual(read_res["subject"], "Alerta diaria")
            self.assertFalse(read_res["attachments_truncated"])
            self.assertIn("Todo en orden", read_res["body"])
            # Sin mark_seen=True, usa BODY.PEEK[] para no marcar el correo como leído
            self.assertEqual(conn.uid.call_args_list[2].args, ("FETCH", "42", "(BODY.PEEK[])"))

            draft_res = mail_mcp.tool_create_draft(self.CFG, {
                "to": "alice@example.com", "subject": "Re: Alerta diaria", "body": "Recibido.", "reply_to_uid": "42"
            })
            self.assertTrue(draft_res["saved"])
            self.assertEqual(draft_res["folder"], "[Gmail]/Drafts")
            sent_bytes = conn.append.call_args.args[3]
            parsed_draft = email.message_from_bytes(sent_bytes)
            self.assertEqual(parsed_draft["In-Reply-To"], "<orig-42@example.com>")
            # References plegada en el original (\r\n\t) se responde en una sola línea.
            self.assertEqual(parsed_draft["References"], "<r1@example.com> <r2@example.com> <orig-42@example.com>")

    def test_validacion_bordes_y_bloqueo_inyeccion_crlf(self):
        with self.assertRaises(ValueError):
            mail_mcp.tool_read_message(self.CFG, {"uid": "42; DELETE"})
        for bad_limit in (0, mail_mcp.MAX_SEARCH_LIMIT + 1, True):
            with self.assertRaises(ValueError):
                mail_mcp.tool_search_messages(self.CFG, {"limit": bad_limit})
        with self.assertRaises(ValueError):
            mail_mcp.tool_send_email(self.CFG, {"to": "a@b.com\r\nBcc: evil@x.com", "subject": "Hi", "body": "Test"})

    def test_send_email_usa_ssl_y_starttls_segun_puerto(self):
        smtp_ssl = MagicMock()
        smtp_ssl.__enter__.return_value = smtp_ssl
        smtp_ssl.send_message.return_value = {}
        with patch.object(mail_mcp.smtplib, "SMTP_SSL", return_value=smtp_ssl) as mock_ssl:
            res = mail_mcp.tool_send_email(self.CFG, {"to": "dest@example.com", "subject": "Hola", "body": "Cuerpo"})
            self.assertTrue(res["sent"])
            mock_ssl.assert_called_once()
            smtp_ssl.login.assert_called_once_with("bot@gmail.com", "app-password")
            smtp_ssl.send_message.assert_called_once()

        cfg_587 = {**self.CFG, "smtp_port": 587}
        smtp_tls = MagicMock()
        smtp_tls.__enter__.return_value = smtp_tls
        smtp_tls.send_message.return_value = {}
        with patch.object(mail_mcp.smtplib, "SMTP", return_value=smtp_tls):
            mail_mcp.tool_send_email(cfg_587, {"to": "dest@example.com", "subject": "Hola", "body": "Cuerpo"})
            smtp_tls.starttls.assert_called_once()
            smtp_tls.login.assert_called_once_with("bot@gmail.com", "app-password")

    def test_el_mensaje_se_compone_sin_resolver_el_nombre_del_equipo(self):
        # make_msgid sin dominio llama a socket.getfqdn, que sin DNS inverso tarda decenas de segundos (macOS).
        with patch("socket.getfqdn", side_effect=AssertionError("getfqdn")):
            msg, _paths = mail_mcp._build_email_message(None, self.CFG, {"to": "dest@example.com", "subject": "Hola", "body": "Cuerpo"})
        self.assertTrue(msg["Message-ID"].endswith("@gmail.com>"), msg["Message-ID"])

    def test_adjuntos_en_el_borde_exacto_y_aviso_de_truncado(self):
        for count, expect_truncated in ((mail_mcp.MAX_ATTACHMENTS, False), (mail_mcp.MAX_ATTACHMENTS + 1, True)):
            msg = email.message.EmailMessage()
            msg["Subject"] = "Con adjuntos"
            msg.set_content("Texto")
            for idx in range(count):
                msg.add_attachment(b"x", maintype="application", subtype="octet-stream", filename=f"f{idx}.bin")
            _body, attachments, _truncated, att_truncated = mail_mcp._extract_body_and_attachments(msg)
            self.assertEqual(len(attachments), mail_mcp.MAX_ATTACHMENTS)
            self.assertIs(att_truncated, expect_truncated)


class MailMcpOutboxAttachmentsTest(unittest.TestCase):
    CFG = MailMcpOperationsTest.CFG
    COMPOSE = {"to": "dest@example.com", "subject": "Informe", "body": "Adjunto el informe."}

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.outbox = self.root / "outbox"
        patcher = patch.object(mail_mcp, "OUTBOX_DIR", self.outbox)
        patcher.start()
        self.addCleanup(patcher.stop)
        mail_mcp.ensure_outbox()

    def _smtp(self):
        smtp = MagicMock()
        smtp.__enter__.return_value = smtp
        smtp.send_message.return_value = {}
        return smtp

    def test_send_email_adjunta_por_nombre_y_borra_tras_enviar(self):
        (self.outbox / "informe.pdf").write_bytes(b"%PDF-1.4 datos")
        (self.outbox / "notas.txt").write_bytes("línea".encode("utf-8"))
        smtp = self._smtp()
        with patch.object(mail_mcp.smtplib, "SMTP_SSL", return_value=smtp):
            res = mail_mcp.tool_send_email(self.CFG, {**self.COMPOSE, "attachments": ["informe.pdf", "notas.txt"]})
        self.assertEqual(res["attachments"], ["informe.pdf", "notas.txt"])
        self.assertNotIn("attachments_not_removed", res)
        sent = email.message_from_bytes(smtp.send_message.call_args.args[0].as_bytes(), policy=email.policy.default)
        parts = {part.get_filename(): part for part in sent.iter_attachments()}
        self.assertEqual(parts["informe.pdf"].get_content_type(), "application/pdf")
        self.assertEqual(parts["informe.pdf"].get_content(), b"%PDF-1.4 datos")
        self.assertEqual(parts["notas.txt"].get_content_type(), "text/plain")
        self.assertEqual(list(self.outbox.iterdir()), [])

    def test_send_email_informa_del_rechazo_parcial_y_conserva_los_adjuntos(self):
        attachment = self.outbox / "a.bin"
        attachment.write_bytes(b"x")
        refused = {"rechazado@example.com": (550, b"Unavailable")}
        for port, transport in ((465, "SMTP_SSL"), (587, "SMTP")):
            with self.subTest(port=port):
                smtp = self._smtp()
                smtp.send_message.return_value = refused
                with patch.object(mail_mcp.smtplib, transport, return_value=smtp):
                    result = mail_mcp.tool_send_email(
                        {**self.CFG, "smtp_port": port},
                        {**self.COMPOSE, "cc": "rechazado@example.com", "attachments": [attachment.name]},
                    )
                self.assertTrue(result["sent"])
                self.assertTrue(result["partial"])
                self.assertEqual(result["rejected_recipients"], {"rechazado@example.com": 550})
                self.assertEqual(attachment.read_bytes(), b"x")
                smtp.send_message.assert_called_once()

    def test_create_draft_borra_tras_guardar_y_un_fallo_conserva_los_adjuntos(self):
        (self.outbox / "a.bin").write_bytes(b"x")
        conn = MagicMock()
        conn.list.return_value = ("OK", [b'(\\Drafts) "/" "Drafts"'])
        conn.append.return_value = ("NO", [b"quota"])
        with patch.object(mail_mcp, "_open_imap", return_value=conn):
            with self.assertRaises(ValueError):
                mail_mcp.tool_create_draft(self.CFG, {**self.COMPOSE, "attachments": ["a.bin"]})
            self.assertTrue((self.outbox / "a.bin").exists())
            conn.append.return_value = ("OK", [b"[APPENDUID 1 7]"])
            res = mail_mcp.tool_create_draft(self.CFG, {**self.COMPOSE, "attachments": ["a.bin"]})
        self.assertEqual(res["attachments"], ["a.bin"])
        self.assertFalse((self.outbox / "a.bin").exists())

        (self.outbox / "b.bin").write_bytes(b"y")
        smtp = self._smtp()
        smtp.send_message.side_effect = mail_mcp.smtplib.SMTPRecipientsRefused({"dest@example.com": (550, b"Unavailable")})
        with patch.object(mail_mcp.smtplib, "SMTP_SSL", return_value=smtp), self.assertRaises(mail_mcp.smtplib.SMTPRecipientsRefused):
            mail_mcp.tool_send_email(self.CFG, {**self.COMPOSE, "attachments": ["b.bin"]})
        self.assertTrue((self.outbox / "b.bin").exists())

    def test_topes_de_numero_y_tamano_en_el_borde_exacto(self):
        names = [f"f{idx}.bin" for idx in range(mail_mcp.MAX_OUTGOING_ATTACHMENTS + 1)]
        for name in names:
            (self.outbox / name).write_bytes(b"1")
        self.assertEqual(len(mail_mcp._load_outbox_attachments(names[:-1])), mail_mcp.MAX_OUTGOING_ATTACHMENTS)
        with self.assertRaisesRegex(ValueError, str(mail_mcp.MAX_OUTGOING_ATTACHMENTS)):
            mail_mcp._load_outbox_attachments(names)

        (self.outbox / "grande.bin").write_bytes(b"x" * 8)
        with patch.object(mail_mcp, "MAX_OUTGOING_ATTACHMENT_BYTES", 9):
            self.assertEqual(len(mail_mcp._load_outbox_attachments(["grande.bin", "f0.bin"])), 2)
            with self.assertRaisesRegex(ValueError, "9 bytes"):
                mail_mcp._load_outbox_attachments(["grande.bin", "f0.bin", "f1.bin"])

    def test_solo_nombres_de_ficheros_normales_de_la_carpeta_de_salida(self):
        secret = self.root / "secreto.txt"
        secret.write_text("clave")
        (self.outbox / "enlace.txt").symlink_to(secret)
        (self.outbox / "carpeta").mkdir()
        (self.outbox / "ok.txt").write_text("ok")
        for bad in (["../secreto.txt"], [str(secret)], ["sub/ok.txt"], ["..\\x"], ["C:x"], [".."], [""],
                    ["enlace.txt"], ["carpeta"], ["no-existe.txt"], ["ok.txt", "ok.txt"], "ok.txt", [3]):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                mail_mcp._load_outbox_attachments(bad)
        self.assertTrue(secret.exists())
        if sys.platform != "win32":
            self.assertEqual(self.outbox.stat().st_mode & 0o777, 0o700)


class MailMcpStdioIntegrationTest(unittest.TestCase):
    def test_stdio_handshake_y_politica_por_defecto_desde_manager(self):
        data_dir = use_data_dir(self)
        services_root = data_dir / "services"
        target_dir = services_root / "mail"
        target_dir.mkdir(parents=True)
        for name in ("service.json", "mail_mcp_server.py"):
            (target_dir / name).write_text((MAIL_DIR / name).read_text(encoding="utf-8"), encoding="utf-8")

        manager = zerochat.McpServiceManager(services_root)
        self.addCleanup(manager.close)
        zerochat.save_secret("mcp:mail:MAIL_PASSWORD", "app-secret")

        # Sin las opciones de texto obligatorias no arranca
        missing = next(s for s in manager.start("mail") if s["id"] == "mail")
        self.assertEqual(missing["status"], "error")
        self.assertIn("MAIL_IMAP_HOST", missing["error"])

        # Validación de opciones desconocidas o tipo incorrecto
        with self.assertRaises(ValueError):
            manager.configure("mail", {"UNKNOWN": "x"})
        with self.assertRaises(ValueError):
            manager.configure("mail", {"MAIL_IMAP_HOST": True})
        with self.assertRaises(ValueError):
            manager.configure("mail", {"MAIL_USER": "x" * (zerochat.MAX_OPTION_TEXT_LENGTH + 1)})

        manager.configure("mail", {"MAIL_IMAP_HOST": " imap.gmail.com ", "MAIL_USER": "bot@gmail.com"})
        servers = manager.start("mail")
        mail_status = next(s for s in servers if s["id"] == "mail")
        self.assertEqual(mail_status["status"], "running", mail_status.get("error"))
        self.assertEqual(mail_status["userOptions"], {"MAIL_IMAP_HOST": "imap.gmail.com", "MAIL_USER": "bot@gmail.com"})
        tools = {t["name"]: t for t in manager.tools()}
        self.assertIn("mail_search_messages", tools)
        self.assertIn("mail_send_email", tools)
        self.assertFalse(tools["mail_send_email"]["metadata"]["enabledByDefault"])
        self.assertTrue(tools["mail_read_message"]["metadata"]["enabledByDefault"])
        # También una llamada real por stdio devuelve error JSON-RPC controlado cuando faltan parámetros
        err_call = manager.call("mail_read_message", {"uid": "bad"})
        self.assertTrue(err_call["isError"])
        self.assertIn("uid", err_call["content"][0]["text"])
        # Cambiar una opción de texto en marcha detiene el proceso para que no siga con el valor antiguo
        stopped = next(s for s in manager.configure("mail", {"MAIL_USER": "other@gmail.com"}) if s["id"] == "mail")
        self.assertEqual(stopped["status"], "stopped")
