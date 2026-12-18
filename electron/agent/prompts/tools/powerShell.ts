const IS_WIN = process.platform === 'win32'

export const POWERSHELL_NAME = 'PowerShell'

const WIN_DESCRIPTION = `Run a one-off Windows PowerShell command and wait for it to finish (UTF-8 output). Use this instead of run_terminal_cmd only when you need its extra parameters: "working_directory" (optional, workspace-relative) or "timeout_ms" (optional, for waits longer than 120s). For long-running commands use StartTerminalTask instead. Use PowerShell syntax, not bash-only syntax. Keep commands non-interactive.`

const POSIX_DESCRIPTION = `Run a one-off shell command via the system shell (bash/zsh) and wait for it to finish (UTF-8 output). Use this instead of run_terminal_cmd only when you need its extra parameters: "working_directory" (optional, workspace-relative) or "timeout_ms" (optional, for waits longer than 120s). For long-running commands use StartTerminalTask instead. Use POSIX shell syntax, not PowerShell-only cmdlets. Keep commands non-interactive.`

export const POWERSHELL_DESCRIPTION = IS_WIN ? WIN_DESCRIPTION : POSIX_DESCRIPTION
