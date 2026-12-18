export const TERMINAL_NAME = 'run_terminal_cmd'

export const TERMINAL_DESCRIPTION = `Run a one-off shell command in the workspace root and wait for it to finish; returns exit code, stdout, stderr. Shell state does not persist between calls. Default timeout 120s. Use PowerShell for a custom working_directory or a longer timeout, and StartTerminalTask for long-running or interactive commands. Write commands in the machine's shell syntax (PowerShell on Windows: no &&, ||, heredocs, export). Keep commands non-interactive (-y / --yes).`
