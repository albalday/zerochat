import json
import unittest
from unittest import mock

from backend import http_post, use_data_dir, zerochat


def rpc(method, params=None):
    return {"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}


class LoginTest(unittest.TestCase):
    """zerochat/login con la comprobación de la contraseña del sistema simulada."""

    def setUp(self):
        self.token_file = use_data_dir(self) / "config" / "token.json"
        self.clock = 1000.0
        self.checked = []
        for target, value in (
            ("LOGIN_FAILURES", 0),
            ("LOGIN_LOCKED_UNTIL", 0.0),
            ("SESSION_TOKEN_DATE", ""),
            ("system_account", lambda: "ana"),
            ("check_system_password", lambda user, password: self.checked.append(user) or password == "buena"),
        ):
            patcher = mock.patch.object(zerochat, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = mock.patch.object(zerochat.time, "monotonic", lambda: self.clock)
        patcher.start()
        self.addCleanup(patcher.stop)

    def attempt(self, user="ana", password="buena"):
        try:
            return zerochat.login({"user": user, "password": password})
        except zerochat.LoginError as exc:
            return exc

    def test_la_cuenta_que_ejecuta_zerochat_recibe_un_token_remoto_y_otro_usuario_falla_sin_delatarla(self):
        local_token = zerochat.get_daily_token()
        result = self.attempt()
        remote_token = result.get("token", "")
        self.assertTrue(len(remote_token) >= 32)
        self.assertNotEqual(remote_token, local_token)
        grant = zerochat.resolve_token(remote_token)
        self.assertIsNotNone(grant)
        self.assertEqual(grant.kind, "remote")

        tokens = [remote_token]
        for _ in range(zerochat.MAX_REMOTE_TOKENS):
            tokens.append(self.attempt()["token"])
        self.assertIsNone(zerochat.resolve_token(tokens[0]))
        self.assertIsNotNone(zerochat.resolve_token(tokens[-1]))

        self.checked.clear()
        other = self.attempt(user="root")
        self.assertEqual(other.code, zerochat.LOGIN_FAILED_CODE)
        self.assertEqual(self.checked, ["ana"], "se comprueba la contraseña de la cuenta propia también con otro usuario")
        self.assertEqual(zerochat.LOGIN_FAILURES, 1)

    def test_usuario_y_contrasena_son_textos_acotados(self):
        limit = zerochat.LOGIN_MAX_FIELD_LENGTH
        for params in ({}, {"user": "ana"}, {"user": "", "password": "x"}, {"user": "ana", "password": 7},
                       {"user": "ana", "password": "x" * (limit + 1)}, {"user": "ana\x00", "password": "x"},
                       {"user": "ana", "password": "x\x00y"}):
            with self.subTest(params=params):
                with self.assertRaises(zerochat.LoginError) as raised:
                    zerochat.login(params)
                self.assertEqual(raised.exception.code, -32602)
        self.assertEqual(self.checked, [])
        self.assertEqual(self.attempt(password="x" * limit).code, zerochat.LOGIN_FAILED_CODE)

    def test_tras_n_fallos_seguidos_el_intento_n_mas_1_se_rechaza_sin_comprobarlo_hasta_que_pasa_el_bloqueo(self):
        limit = zerochat.LOGIN_MAX_FAILURES
        for _ in range(limit - 1):
            self.attempt(password="mala")
        # Un acierto antes del tope pone a cero la cuenta de fallos.
        self.assertIn("token", self.attempt())
        for _ in range(limit):
            self.assertEqual(self.attempt(password="mala").code, zerochat.LOGIN_FAILED_CODE)
        self.assertEqual(len(self.checked), 2 * limit)

        locked = self.attempt()
        self.assertEqual(locked.code, zerochat.LOGIN_LOCKED_CODE)
        self.assertEqual(locked.data, {"retryAfter": int(zerochat.LOGIN_LOCKOUT_SECONDS)})
        self.assertEqual(len(self.checked), 2 * limit, "el intento N+1 no llega a comprobar la contraseña")

        self.clock += zerochat.LOGIN_LOCKOUT_SECONDS - 0.5
        self.assertEqual(self.attempt().data, {"retryAfter": 1})
        self.clock += 0.5
        self.assertIn("token", self.attempt())

    def test_el_registro_dice_desde_donde_llega_cada_peticion_y_enlaza_la_sesion_remota_con_su_login(self):
        client = ("192.168.1.20", 51234)
        # Las cabeceras las elige el cliente: un escape de terminal no llega a la consola.
        failed = http_post(rpc("zerochat/login", {"user": "root", "password": "mala"}),
                           {"User-Agent": "curl/8\x1b[2J", "X-Forwarded-For": "203.0.113.7"}, client)
        self.assertIn("usuario='root' desde 192.168.1.20:51234 X-Forwarded-For='203.0.113.7' Host='127.0.0.1' "
                      "User-Agent='curl/8?[2J' - ERROR: [-32001]", failed.log)
        self.assertNotIn("\x1b", failed.log)
        self.assertNotIn("mala", failed.log)

        login = http_post(rpc("zerochat/login", {"user": "ana", "password": "buena"}), {}, client)
        token = login.body["result"]["token"]
        fingerprint = zerochat.token_fingerprint(token)
        self.assertIn(f"[rpc: zerochat/login] usuario='ana' [remoto {fingerprint}] desde 192.168.1.20:51234", login.log)
        session = http_post(rpc("zerochat/conversations/list"), {"X-ZeroChat-Token": token}, ("10.0.0.9", 40000))
        self.assertIn(f"<-- 200 OK / [rpc: zerochat/conversations/list] [remoto {fingerprint}] desde 10.0.0.9:40000 (", session.log)
        self.assertNotIn(token, login.log + session.log)

        for headers, reason in (({"X-ZeroChat-Token": token[::-1]}, "Token de sesión inválido o caducado"), ({}, "Token de sesión ausente")):
            with self.subTest(reason=reason):
                rejected = http_post(rpc("zerochat/conversations/list"), headers, ("::1", 40001, 0, 0))
                self.assertEqual(rejected.status, 401)
                self.assertIn(f"<-- 401 Unauthorized / desde [::1]:40001 Host='127.0.0.1' - ERROR: {reason} (", rejected.log)


@unittest.skipUnless(zerochat.os.name == "nt", "LogonUserW de Windows")
class WindowsLogonTest(unittest.TestCase):
    """LogonUserW real: una contraseña incorrecta se rechaza sin excepción (la correcta no está en el CI)."""

    def test_una_contrasena_incorrecta_de_la_cuenta_del_sistema_da_false(self):
        wrong = "zerochat-" + zerochat.secrets.token_hex(16)
        self.assertIs(zerochat.check_system_password(zerochat.system_account(), wrong), False)
