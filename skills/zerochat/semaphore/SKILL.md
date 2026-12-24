---
name: semaphore
description: Serialize or limit concurrency in a user-defined section of a turn across any tools, including file operations, HTTP, MCP and commands. Wait before entering and release on exit.
---

# Protect a critical section

Use the boundaries and resource specified by the user. For example, acquire `index`, call `read_file`, fetch updates over HTTP, call `write_file`, then release. Keep unrelated work outside. For a whole subagent use its `semaphore` setting.

## 1. Acquire

Start the helper once with `run_command(background=true)`. Replace `req-7c41bd92` with a fresh request ID for each attempt so concurrent commands in one project are distinct. Replace `index` with the shared resource.

```sh
python3 -I "$HOME/zerochat/skills/zerochat/semaphore/scripts/semaphore.py" --acquire req-7c41bd92 index
```

Use the actual installed path to this skill's script. On Windows use `python -I`. Use Python 3.10+ and a managed background job that you can stop.

- Keep your own returned `job_id`. Never adopt a job from a duplicate-command error.
- Enter only when the job is running and its output contains `ACQUIRED req-7c41bd92 index` with your ID and normalized resource. If still waiting, use `check_command(job_id, pattern="ACQUIRED req-7c41bd92", wait_seconds=120)` and inspect `new_output`. Repeat on wait expiry without starting another job.
- Optional `--timeout 600` before the resource limits queue time (1–86400 seconds, exit 6 on expiry). By default the helper waits until admitted. If it exits, do not enter. If abandoning a wait, release the job immediately.

## 2. Run the protected steps

Use the requested tools directly with their normal permissions. Wait for all protected work to finish. If the holder exits unexpectedly, stop accessing the resource.

## 3. Release

Always call `check_command(job_id, stop=true)` on your holder as soon as the section ends, including on error or cancellation. Confirm the job has stopped. If interrupted before cleanup, identify and stop your own leftover job before retrying. The OS releases the slot when the holder exits.

All participants on the same host and ZeroChat data directory must use the same name and capacity. Use `index` for exclusive access or `gpu:3` for up to three holders within the backend's run limit. Names and request IDs use 1–64 lowercase ASCII letters, digits, hyphens or underscores, starting with a letter or digit. Whole-run semaphores share these slots. Never reacquire a resource held by your own run.
