"""Hold a named ZeroChat semaphore until stopped."""

import argparse
import os
import runpy
import subprocess
import sys
import threading
from types import SimpleNamespace


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--timeout", type=int, help="maximum seconds to wait for a slot")
    parser.add_argument("--acquire", metavar="REQUEST", help="unique request name for a background holder")
    parser.add_argument("semaphore", metavar="NAME[:SLOTS]")
    parser.add_argument("command", nargs=argparse.REMAINDER, metavar="-- COMMAND [ARG ...]")
    args = parser.parse_args()
    if args.acquire is None and not args.command:
        parser.error("expected --acquire REQUEST or a command after the semaphore")
    if args.acquire is not None and args.command:
        parser.error("--acquire does not accept a command")

    # Use the running backend even for a standalone zerochat.py or a different virtual environment.
    backend = os.environ.get("ZEROCHAT_BACKEND_FILE")
    if backend:
        zc = SimpleNamespace(**runpy.run_path(backend))
    else:
        import zerochat as zc

    if args.acquire is not None and not zc.SEMAPHORE_NAME_RE.fullmatch(args.acquire):
        parser.error("request must follow the semaphore name format")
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
        if args.acquire is not None:
            print(f"ACQUIRED {args.acquire} {spec}", flush=True)
            threading.Event().wait()  # check_command(stop=true) ends this job and the OS releases its lock.
            return 0
        # Compatibility with existing NAME -- COMMAND invocations.
        code = subprocess.run(args.command, check=False).returncode
        return 128 - code if code < 0 else code


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ImportError, OSError) as exc:
        sys.exit(f"semaphore: {exc}")
