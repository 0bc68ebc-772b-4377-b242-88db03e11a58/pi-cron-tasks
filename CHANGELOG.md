# Changelog

## [0.1.0] - 2026-12-04

### Added

- Project-scoped scheduled tasks managed via `/cron` (`list`, `add`, `run`, `pause`, `resume`, `stop`, `remove`, `help`, and interactive menu).
- Schedule support for duration shorthands (`30s`, `5m`, `1h30m`, `@every 5m`), 5-field cron expressions, standard macros (`@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`), and `--once` one-shot tasks.
- Isolated subprocess execution (`pi --mode json -p --no-session`) with `PI_CRON_WORKER=1` recursion guard, per-task model/thinking/tools/cwd/timeout overrides (default 10m), and overlap protection.
- Prompt file support via `--prompt-file` / `-f` with creation-time existence validation and dynamic re-reading on every run.
- Pure-ASCII TUI rendering: footer status countdown, multi-line live progress widget during execution, and durable `cron-task-run` transcript cards with expandable step timelines that stay out of the main LLM context.
