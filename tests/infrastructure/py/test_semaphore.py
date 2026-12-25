import os
import signal
import subprocess
import sys
import time
import unittest
from pathlib import Path

from backend import use_data_dir, zerochat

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


if __name__ == "__main__":
    unittest.main()
