"""Run one foreground command under a named ZeroChat semaphore."""

import argparse
import os
import runpy
import subprocess
import sys
from types import SimpleNamespace


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--timeout", type=int, help="maximum seconds to wait for a slot")
    parser.add_argument("semaphore", metavar="NAME[:SLOTS]")
    parser.add_argument("command", nargs=argparse.REMAINDER, metavar="-- COMMAND [ARG ...]")
    args = parser.parse_args()
    if not args.command:
        parser.error("expected a command after the semaphore")

    # Use the running backend even for a standalone zerochat.py or a different virtual environment.
    backend = os.environ.get("ZEROCHAT_BACKEND_FILE")
    if backend:
        zc = SimpleNamespace(**runpy.run_path(backend))
    else:
        import zerochat as zc

    if args.timeout is not None and not 1 <= args.timeout <= zc.SEMAPHORE_TIMEOUT_MAX:
        parser.error(f"--timeout must be between 1 and {zc.SEMAPHORE_TIMEOUT_MAX} seconds")
    try:
        spec = zc.validate_semaphore_spec(args.semaphore)
    except ValueError as exc:
        parser.error(str(exc))

    session = zc.RunSession(semaphore=spec, semaphore_timeout_seconds=args.timeout, persist_state=False)
    with zc.acquire_run_semaphore(session) as acquired:
        if not acquired:
            print(session.error, file=sys.stderr)
            return zc.RUN_EXIT_LIMIT
        code = subprocess.run(args.command, check=False).returncode
        return 128 - code if code < 0 else code


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ImportError, OSError) as exc:
        sys.exit(f"semaphore: {exc}")
