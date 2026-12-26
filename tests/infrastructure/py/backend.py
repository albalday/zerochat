"""Carga zerochat.py una sola vez por proceso para todas las pruebas de unittest."""

import faulthandler
import importlib.util
import io
import json
import os
import sys
import tempfile
import threading
import urllib.parse
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ZEROCHAT_PY = Path(__file__).resolve().parents[3] / "zerochat.py"

# Con ZEROCHAT_TEST_HANG_SECONDS (la CI), una suite que se cuelga vuelca la pila de cada hilo y termina con error en
# vez de agotar el plazo del job, que GitHub cancela sin conservar su log.
_HANG_SECONDS = int(os.environ.get("ZEROCHAT_TEST_HANG_SECONDS") or 0)
if _HANG_SECONDS > 0:
    faulthandler.dump_traceback_later(_HANG_SECONDS, exit=True)


def load_zerochat(name: str):
    """Ejecuta zerochat.py como un módulo nuevo con ese nombre."""
    spec = importlib.util.spec_from_file_location(name, ZEROCHAT_PY)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


# El gestor MCP global fija su directorio de datos al importarse: el proceso de pruebas usa uno
# temporal, nunca el del usuario.
_PROCESS_DATA_DIR = tempfile.TemporaryDirectory(prefix="zerochat-py-tests-")
os.environ["ZEROCHAT_DATA_DIR"] = _PROCESS_DATA_DIR.name
zerochat = load_zerochat("zerochat")
# Las reglas por defecto dan RWX sobre el temporal del sistema, donde las pruebas crean sus proyectos y las
# carpetas «de fuera»: el proceso usa como temporal del sistema una carpeta propia, para que sigan estando fuera.
zerochat.SYSTEM_TEMP_DIR = (Path(_PROCESS_DATA_DIR.name) / "system-tmp").resolve()


def http_post(rpc: dict, headers: dict, client_address=("127.0.0.1", 50000)) -> SimpleNamespace:
    """
    Un POST entero al manejador, en memoria (sin sockets ni plazos de red): su estado, el cuerpo JSON de la
    respuesta y lo que registró en consola.
    """
    body = json.dumps(rpc).encode()
    fields = {"Host": "127.0.0.1", "Content-Type": "application/json", **headers, "Content-Length": len(body)}
    request = ("POST / HTTP/1.0\r\n" + "".join(f"{name}: {value}\r\n" for name, value in fields.items()) + "\r\n").encode() + body
    connection = mock.Mock(sent=bytearray())
    connection.makefile.side_effect = lambda mode, *args: io.BytesIO(request) if "r" in mode else io.BytesIO()
    connection.sendall.side_effect = connection.sent.extend
    with mock.patch("sys.stderr", io.StringIO()), mock.patch("sys.stdout", io.StringIO()) as log:
        zerochat.ZeroChatServerHandler(connection, client_address, mock.Mock())
    head, _, payload = bytes(connection.sent).partition(b"\r\n\r\n")
    return SimpleNamespace(status=int(head.split(b" ", 2)[1]), body=json.loads(payload) if payload else None, log=log.getvalue())


def rpc_request(method: str, params: dict | None = None, req_id=1) -> dict:
    """Construye una petición JSON-RPC 2.0 estándar."""
    return {"jsonrpc": "2.0", "id": req_id, "method": method, "params": {} if params is None else params}


def post_rpc(
    method: str,
    params: dict | None = None,
    *,
    headers: dict | None = None,
    token: str | None = None,
    user_agent: str | None = None,
    project=None,
    client_address=("127.0.0.1", 50000),
) -> SimpleNamespace:
    """Envía una petición JSON-RPC al manejador en memoria con las cabeceras de sesión opcionales."""
    merged = dict(headers or {})
    if token is not None:
        merged["X-ZeroChat-Token"] = token
    if user_agent is not None:
        merged["User-Agent"] = user_agent
    if project is not None:
        merged["X-ZeroChat-Project"] = urllib.parse.quote(str(project))
    return http_post(rpc_request(method, params), merged, client_address)


def start_http_server(test, handler, *, poll_interval: float = 0.01):
    """
    Arranca un ZeroChatHTTPServer en un puerto libre (sin socket.getfqdn) y registra
    su parada ordenada (shutdown antes de server_close) en la limpieza del caso.
    """
    server = zerochat.ZeroChatHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": poll_interval}, daemon=True).start()
    test.addCleanup(server.server_close)
    test.addCleanup(server.shutdown)
    return server


def use_patch(test, patcher):
    """Arranca un parche de unittest.mock y registra su parada al terminar el caso."""
    started = patcher.start()
    test.addCleanup(patcher.stop)
    return started


def use_project(test, path: Path):
    """Fija el proyecto del servidor para la prueba (sin cambiar el directorio del proceso) y devuelve su contexto."""
    use_patch(test, mock.patch.object(zerochat, "PROJECT_DIR", Path(path).resolve()))
    return zerochat.project_context()


def use_data_dir(test) -> Path:
    """
    Da a la prueba un ZEROCHAT_DATA_DIR temporal propio, que se borra al terminar. Devuelve su ruta canónica,
    la que usa zerochat: el temporal puede pasar por un enlace (/var en macOS) o un nombre corto (RUNNER~1 en Windows).
    """
    data_dir = tempfile.TemporaryDirectory()
    test.addCleanup(data_dir.cleanup)
    use_patch(test, mock.patch.dict(os.environ, {"ZEROCHAT_DATA_DIR": data_dir.name}))
    return Path(data_dir.name).resolve()

