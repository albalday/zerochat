---
name: semaphore
description: Protect a critical section within a turn. Run one command exclusively or limit concurrent commands sharing a named resource across ZeroChat agents and projects.
---

# Protect part of a turn

Use one `run_command` call for the critical section. Prepare inputs before it and process the result afterwards. Use the script next to this skill at `scripts/semaphore.py`. Use the actual installed path if the data directory is customized.

Exclusive access to a shared index:

```sh
python3 -I "$HOME/zerochat/skills/zerochat/semaphore/scripts/semaphore.py" index -- python3 rebuild_index.py
```

At most three GPU jobs at once, waiting up to 600 seconds for a slot:

```sh
python3 -I "$HOME/zerochat/skills/zerochat/semaphore/scripts/semaphore.py" --timeout 600 gpu:3 -- python3 render.py scene.json
```

On Windows use `python -I` and the installed script path. Use Python 3.10 or later. Outside ZeroChat's command environment the interpreter needs the ZeroChat package.

- Agree on one name and capacity per resource. Use 1–64 lowercase ASCII letters, digits, hyphens or underscores, starting with a letter or digit. The default is one slot. Use `name:N` for up to N concurrent holders, within the backend's run limit.
- Locks are shared with whole-run semaphores on the same host and ZeroChat data directory. Never reacquire a lock held by your own run. For an entire agent use its existing `semaphore` setting.
- Pass the executable and arguments separately. For several dependent operations, run a trusted foreground script that completes all of them before returning. Do not detach work, place shell operators outside the protected command, or hold a lock across tool calls. Respect project permissions for the full operation.
- The script waits for a slot, runs the command, and releases the slot on exit, including failure. Output and exit status come from the command. Optional `--timeout` (1–86400 seconds) limits only the queue wait. On expiry the script prints the semaphore limit and exits with code 6 without starting the command. By default it waits until admitted.
- If `run_command` returns a running job, keep its `job_id` and use `check_command` with `wait_seconds` until it finishes. Do not relaunch it. Ending a wait leaves the job queued or running. To cancel the job use `check_command` with `stop=true`.
