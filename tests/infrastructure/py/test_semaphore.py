import importlib.util
import io
import json
import os
import shlex
import signal
import subprocess
import sys
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import use_data_dir, use_patch, use_project, zerochat

_LOCK_CHILD_CODE = r"""
import os, sys, time
path = sys.argv[1]
fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
if os.name == "nt":
    import msvcrt
    if os.fstat(fd).st_size == 0:
        os.write(fd, b"\0")
    os.lseek(fd, 0, os.SEEK_SET)
    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
else:
    import fcntl
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
sys.stdout.write("locked\n")
sys.stdout.flush()
sys.stdin.readline()
"""


class RunSemaphoreTest(unittest.TestCase):
    def setUp(self):
        self.data_dir = use_data_dir(self)
        self.locks_dir = self.data_dir / zerochat.LOCKS_DIR_NAME

    def _spawn_holder(self, slot_file: Path) -> subprocess.Popen:
        slot_file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        proc = subprocess.Popen(
            [sys.executable, "-c", _LOCK_CHILD_CODE, str(slot_file)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(self._cleanup_proc, proc)
        line = proc.stdout.readline().strip() if proc.stdout else ""
        self.assertEqual(line, "locked")
        return proc

    @staticmethod
    def _cleanup_proc(proc: subprocess.Popen) -> None:
        if proc.poll() is None:
            try:
                proc.kill()
            except OSError:
                pass
            proc.wait(timeout=5)
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            if stream:
                stream.close()

    def test_validacion_bordes_run_file_y_launch_inline(self):
        name_64 = "a" * zerochat.MAX_SEMAPHORE_NAME_LENGTH
        name_65 = "a" * (zerochat.MAX_SEMAPHORE_NAME_LENGTH + 1)
        max_slots = zerochat.MAX_CONCURRENT_RUNS

        # Normalización y bordes N / N+1 de nombre (64 vs 65) y concurrencia (1..8 vs 0 y 9).
        self.assertEqual(zerochat.validate_semaphore_spec("whatsapp"), "whatsapp")
        self.assertEqual(zerochat.validate_semaphore_spec("whatsapp:1"), "whatsapp")
        self.assertEqual(zerochat.validate_semaphore_spec(f"{name_64}:{max_slots}"), f"{name_64}:{max_slots}")
        for invalid in ("", "WhatsApp", "-mal", f"{name_65}", "gpu:0", f"gpu:{max_slots + 1}", "gpu:dos"):
            with self.assertRaises(ValueError, msg=invalid):
                zerochat.validate_semaphore_spec(invalid)

        # Ida y vuelta en run-file Markdown y RUN_LAUNCH_KEYS.
        raw = (
            "---\n"
            "agent: whatsapp\n"
            "semaphore: whatsapp:2\n"
            "semaphoreTimeout: 86400\n"
            "---\n"
            "Manual\n"
            "<!-- prompt -->\n"
            "Hola\n"
        ).encode("utf-8")
        parsed = zerochat.parse_run_request(raw)
        self.assertEqual(parsed["semaphore"], "whatsapp:2")
        self.assertEqual(parsed["semaphoreTimeout"], 86400)
        self.assertEqual(zerochat.parse_run_request(zerochat.format_run_request(parsed).encode("utf-8")), parsed)
        self.assertIn("semaphore", zerochat.RUN_LAUNCH_KEYS)
        self.assertIn("semaphoreTimeout", zerochat.RUN_LAUNCH_KEYS)

        # semaphoreTimeout sin semaphore y borde 86401 fallan en run-file y en launch_agent inline.
        with self.assertRaisesRegex(ValueError, "requiere semaphore"):
            zerochat.parse_run_request(b"---\nsemaphoreTimeout: 10\n---\n<!-- prompt -->\nHola\n")
        with self.assertRaisesRegex(ValueError, "entre 1 y 86400"):
            zerochat.parse_run_request(b"---\nsemaphore: whatsapp\nsemaphoreTimeout: 86401\n---\n<!-- prompt -->\nHola\n")
        with self.assertRaisesRegex(ValueError, "semaphore_timeout requires semaphore"):
            zerochat._inline_request({"agent": "a", "semaphore_timeout": 10}, "Hola")
        inline = zerochat._inline_request({"agent": "a", "semaphore": "gpu:2", "semaphore_timeout": 30}, "Hola")
        self.assertEqual((inline["semaphore"], inline["semaphoreTimeout"]), ("gpu:2", 30))

    def test_espera_en_cola_y_liberacion_por_cierre_o_sigkill(self):
        holder = self._spawn_holder(self.locks_dir / "whatsapp.0.lock")
        session = zerochat.RunSession("Hola", "local", agent="whatsapp", track_run=True,
                                      semaphore="whatsapp", semaphore_timeout_seconds=5)
        steps: list[str] = []
        orig_set_step = session.set_step
        waiting = "Waiting for semaphore: whatsapp"

        def record_step(text: str):
            steps.append(text)
            orig_set_step(text)
            if text == waiting:
                assert holder.stdin is not None
                holder.stdin.write("\n")
                holder.stdin.flush()
                holder.wait(timeout=5)

        session.set_step = record_step
        with zerochat.acquire_run_semaphore(session) as acquired:
            self.assertTrue(acquired)
            # Mientras estamos dentro, la ranura 0 está bloqueada por este proceso.
            self.assertIsNone(zerochat._try_lock_file(self.locks_dir / "whatsapp.0.lock"))
        self.assertIn(waiting, steps)
        self.assertEqual(steps[-1], "")

        # Tras salir del contexto, la ranura vuelve a estar libre.
        fd = zerochat._try_lock_file(self.locks_dir / "whatsapp.0.lock")
        self.assertIsNotNone(fd)
        zerochat._unlock_file(fd)

        # Si el proceso que retiene el cerrojo muere abruptamente (SIGKILL), el SO lo libera al instante.
        killed = self._spawn_holder(self.locks_dir / "whatsapp.0.lock")
        if hasattr(signal, "SIGKILL"):
            os.kill(killed.pid, signal.SIGKILL)
        else:
            killed.kill()
        killed.wait(timeout=5)
        session2 = zerochat.RunSession("Hola", "local", semaphore="whatsapp", semaphore_timeout_seconds=2)
        with zerochat.acquire_run_semaphore(session2) as acquired2:
            self.assertTrue(acquired2)

    def test_concurrencia_n_y_vencimiento_por_semaphore_timeout_o_timeout_total(self):
        # Con gpu:2 y la ranura 0 ocupada, la segunda ejecución entra al instante por la ranura 1.
        _h0 = self._spawn_holder(self.locks_dir / "gpu.0.lock")
        second = zerochat.RunSession("Hola", "local", semaphore="gpu:2", semaphore_timeout_seconds=1)
        with zerochat.acquire_run_semaphore(second) as acquired_second:
            self.assertTrue(acquired_second)
            # Con las ranuras 0 y 1 ocupadas, la tercera agota semaphoreTimeout y termina en limit (código 6).
            third = zerochat.RunSession("Hola", "local", agent="worker", track_run=True,
                                        semaphore="gpu:2", semaphore_timeout_seconds=1)
            third.started_monotonic = time.monotonic() - 0.75
            with zerochat.acquire_run_semaphore(third) as acquired_third:
                self.assertFalse(acquired_third)
            code, _ = zerochat.run_outcome(third)
            self.assertEqual(code, zerochat.RUN_EXIT_LIMIT)

            # Sin semaphoreTimeout, espera hasta el timeout total del agente y sale también con RUN_EXIT_LIMIT.
            fourth = zerochat.RunSession("Hola", "local", agent="worker", track_run=True,
                                         semaphore="gpu:2", timeout_seconds=1)
            fourth.started_monotonic = time.monotonic() - 0.75
            with zerochat.acquire_run_semaphore(fourth) as acquired_fourth:
                self.assertFalse(acquired_fourth)
            code4, _ = zerochat.run_outcome(fourth)
            self.assertEqual(code4, zerochat.RUN_EXIT_LIMIT)


@unittest.skipIf(os.name == "nt", "Comandos POSIX")
class SemaphoreSkillTest(unittest.TestCase):
    SEMAPHORE_SCRIPT = Path(__file__).resolve().parents[3] / "skills/zerochat/semaphore/scripts/semaphore.py"

    def setUp(self):
        self.data_dir = use_data_dir(self)
        self.project = (self.data_dir / "project").resolve()
        self.project.mkdir()
        use_project(self, self.project)
        jobs = zerochat.JobManager()
        use_patch(self, patch.object(zerochat, "JOBS", jobs))
        self.addCleanup(jobs.shutdown)
        use_patch(self, patch.object(zerochat, "BACKGROUND_STARTUP_WAIT", 0.02))

    def _run(self, command: str, **kwargs):
        return json.loads(zerochat.run_command(command, ctx=zerochat.project_context(), **kwargs))

    def _check(self, job_id: int, **kwargs):
        return json.loads(zerochat.check_command(job_id=job_id, ctx=zerochat.project_context(), **kwargs))

    def _gate(self, name: str) -> Path:
        gate = self.project / name
        os.mkfifo(gate)
        return gate

    def _open_gate(self, gate: Path):
        fd = os.open(gate, os.O_RDWR | os.O_NONBLOCK)
        self.addCleanup(os.close, fd)
        os.write(fd, b"go\n")

    def _follow_log(self, job_id: int, size: int, offset: int = 0) -> tuple[str, int]:
        text = ""
        deadline = time.monotonic() + 5
        while len(text) < size and time.monotonic() < deadline:
            page, err, _ = zerochat.dispatch_jobs("zerochat/jobs/log", {"id": job_id, "offset": offset}, zerochat.project_context())
            self.assertIsNone(err)
            if not page["text"]:
                time.sleep(0.02)
                continue
            text, offset = text + page["text"], page["next"]
        self.assertGreaterEqual(len(text), size)
        return text, offset

    def _load_semaphore_module(self):
        spec = importlib.util.spec_from_file_location("zerochat_semaphore_script", self.SEMAPHORE_SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_skill_semaphore_entre_herramientas(self):
        def acquire(request, *extra, background=True):
            cmd = shlex.join([sys.executable, "-I", str(self.SEMAPHORE_SCRIPT), "--acquire", request, *extra, "index"])
            return self._run(cmd, background=background)

        def admitted(job, request):
            marker = f"ACQUIRED {request} index"
            if marker not in job["output"]:
                job = self._check(job["job_id"], pattern=marker, wait_seconds=5)
                self.assertIn(marker, job["new_output"], job)
            self.assertEqual(job["status"], "running", job)

        first = acquire("first")
        admitted(first, "first")
        ctx = zerochat.project_context()
        zerochat.write_file("index.txt", "one", ctx=ctx)
        expired = acquire("short", "--timeout", "1", background=False)
        self.assertEqual(expired["exit_code"], zerochat.RUN_EXIT_LIMIT, expired)
        self.assertNotIn("ACQUIRED", expired["output"])
        second = acquire("second")
        self.assertEqual(second["output"], "", second)
        self.assertEqual(json.loads(zerochat.read_file("index.txt", ctx=ctx))["content"], "one")
        self.assertEqual(self._check(first["job_id"], stop=True)["status"], "stopped")
        admitted(second, "second")
        self.assertEqual(self._check(second["job_id"], stop=True)["status"], "stopped")

    def test_skill_semaphore_comando_compatible(self):
        def command(spec, *args, timeout=5):
            return shlex.join([sys.executable, "-I", str(self.SEMAPHORE_SCRIPT), "--timeout", str(timeout), spec, "--", *args])

        # El comando protegido ocupa la plaza hasta salir, incluso si pasa a segundo plano.
        gate = self._gate("gate-semaphore")
        holder = self._run(command("index", "sh", "-c", f"echo ready; read _ < '{gate}'; exit 17"), background=True)
        self.assertEqual(holder["status"], "running", holder)
        self._follow_log(holder["job_id"], len("ready"))
        blocked = self._run(command("index", "touch", "forbidden", timeout=1))
        self.assertEqual(blocked["exit_code"], zerochat.RUN_EXIT_LIMIT, blocked)
        self.assertFalse((self.project / "forbidden").exists())
        queued = self._run(command("index", "echo", "a; touch forbidden"), background=True)
        self.assertEqual(queued["status"], "running", queued)
        self._open_gate(gate)
        self.assertEqual(self._check(holder["job_id"], wait_seconds=5)["exit_code"], 17)
        finished = self._check(queued["job_id"], wait_seconds=5)
        self.assertEqual((finished["exit_code"], finished["new_output"]), (0, "a; touch forbidden\n"))
        self.assertFalse((self.project / "forbidden").exists())

        # El semáforo de agente y el de comando comparten las mismas plazas.
        session = zerochat.RunSession(semaphore="gpu:2", persist_state=False)
        with zerochat.acquire_run_semaphore(session):
            self.assertEqual(self._run(command("gpu:2", "echo", "second"))["output"], "second\n")
            with zerochat.acquire_run_semaphore(session):
                self.assertEqual(self._run(command("gpu:2", "echo", "third", timeout=1))["exit_code"], zerochat.RUN_EXIT_LIMIT)

        # Validación CLI de bordes y argumentos inválidos sobre el script real sin reimportar zerochat.py en cada caso.
        script = self._load_semaphore_module()
        maximum = zerochat.SEMAPHORE_TIMEOUT_MAX
        env_without_backend = {k: v for k, v in os.environ.items() if k != "ZEROCHAT_BACKEND_FILE"}
        with patch.dict(os.environ, env_without_backend, clear=True):
            with patch.object(sys, "argv", ["semaphore.py", "--timeout", str(maximum), f"gpu:{zerochat.MAX_CONCURRENT_RUNS}", "--", "true"]):
                self.assertEqual(script.main(), 0)
            for spec, timeout in [("../escape", 1), ("gpu", 0), ("gpu", maximum + 1), (f"gpu:{zerochat.MAX_CONCURRENT_RUNS + 1}", 1)]:
                with patch.object(sys, "argv", ["semaphore.py", "--timeout", str(timeout), spec, "--", "touch", str(self.project / "forbidden")]), \
                        patch("sys.stderr", io.StringIO()), self.assertRaises(SystemExit) as cm:
                    script.main()
                self.assertEqual(cm.exception.code, 2, (spec, timeout))
        self.assertFalse((self.project / "forbidden").exists())


if __name__ == "__main__":
    unittest.main()
