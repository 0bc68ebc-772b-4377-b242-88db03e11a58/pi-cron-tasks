# pi-cron-tasks

A Pi extension that runs scheduled tasks in isolated `pi` subprocesses and renders each result directly in the active Pi TUI without polluting the main conversation context.

## Install and run

### Install from GitHub (recommended)

```bash
# Install globally (tracks main branch)
pi install git:github.com/0bc68ebc-772b-4377-b242-88db03e11a58/pi-cron-tasks

# Install for the current project only
pi install -l git:github.com/0bc68ebc-772b-4377-b242-88db03e11a58/pi-cron-tasks

# Pin to a specific release tag
pi install git:github.com/0bc68ebc-772b-4377-b242-88db03e11a58/pi-cron-tasks@v0.1.0

# Try once without installing
pi -e git:github.com/0bc68ebc-772b-4377-b242-88db03e11a58/pi-cron-tasks@v0.1.0
```

### Manual copy (zero dependencies)

`extensions/pi-cron-tasks/` is completely self-contained. Copy that single directory into Pi's auto-discovery folder:

```bash
# Project-local install
cp -r extensions/pi-cron-tasks /path/to/your-project/.pi/extensions/

# Global install
cp -r extensions/pi-cron-tasks ~/.pi/agent/extensions/
```

### Local development

```bash
pi -e .
pi install -l .
```

## Usage

Manage tasks with `/cron`:

```text
/cron                              Open the interactive task menu
/cron list                         List project tasks and next run times
/cron add 5m Check git status                       Run every 5 minutes
/cron add --prompt-file prompts/check.md 5m         Read prompt from a file on every run
/cron add -f prompts/check.md 5m Extra note         Combine prompt file with inline instructions
/cron add @every 30s Check logs                     Run every 30 seconds
/cron add */15 * * * * Run tests                    Standard 5-field cron expression
/cron add --once 10m Summarize                      Run once after 10 minutes
/cron run <id-or-name>             Trigger a task immediately
/cron pause <id-or-name>           Pause a task
/cron resume <id-or-name>          Resume a paused task
/cron stop <id-or-name|all>        Abort running task(s)
/cron remove <id-or-name>          Delete a task
/cron help                         Show command help
```

Optional flags for `/cron add`:

- `--name <name>`: display name for the task.
- `--prompt-file <path>` (or `-f <path>`): load prompt text from a file (relative to project root or absolute). The file must exist and be non-empty when creating the task, and is re-read on every run so edits take effect automatically.
- `--once`: disable the task automatically after its scheduled run finishes.
- `--model <provider/id>`: override the model for this task.
- `--thinking <level>`: override thinking level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`).
- `--tools <a,b>`: restrict tools for the isolated run.
- `--cwd <dir>`: override working directory relative to the project root.
- `--timeout <duration>`: per-run timeout such as `2m` or `30s` (default `10m`).

## Behavior

- **Isolated context**: each run spawns `pi --mode json -p --no-session` with `PI_CRON_WORKER=1`, so child runs have a fresh context window and never start duplicate schedulers.
- **TUI-only output**: finished runs append a `cron-task-run` custom entry rendered in the chat stream (press `Ctrl+O` to expand full Markdown and tool calls). Results never enter the main session LLM context. Token usage is recorded via `pi.appendUsage()`.
- **Live feedback**: active schedules appear in the footer status line; running tasks show live progress in a temporary widget above the editor.
- **Project scope**: task definitions persist in `.pi/cron-tasks.json` (override with `--cron-file <path>`). Timers start on `session_start` and stop cleanly on `session_shutdown`.

## Test

```bash
npm test
```
