### Fixed

- End a Codex CLI run with `CODEX_TOOL_HOST_FAILURE` as soon as Codex reports a code-mode host session opening failure or a missing code-mode host executable. Stop the subprocess and preserve any usage already reported.
- End a silent Codex startup with `CODEX_CLI_STARTUP_TIMEOUT`. The startup deadline defaults to 30 seconds and can be set through `startupTimeoutMs`. This changes behavior: a launch that used to stay quiet for longer than 30 seconds before its first JSONL event now fails, so raise the option for slow cold starts. After a failure, stdout gets the kill grace plus one second to flush buffered usage, and is then abandoned so a stream held open cannot hang the run.
