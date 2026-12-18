const IS_WIN = process.platform === 'win32'
const SHELL_LABEL = IS_WIN ? 'Windows PowerShell' : 'shell (bash/zsh)'

export const START_TERMINAL_TASK_NAME = 'StartTerminalTask'
export const READ_TERMINAL_TASK_NAME = 'ReadTerminalTask'
export const STOP_TERMINAL_TASK_NAME = 'StopTerminalTask'
export const WRITE_TERMINAL_TASK_NAME = 'WriteTerminalTask'

export const START_TERMINAL_TASK_DESCRIPTION = `Start a ${SHELL_LABEL} command as a background task and return a task id immediately (does not wait for completion). Use it for long-running commands (servers, watchers, installs, builds) or commands that prompt for input. "working_directory" is optional and workspace-relative; don't add "&". Follow up with ReadTerminalTask (status/output), WriteTerminalTask (answer prompts), StopTerminalTask (terminate).`

export const READ_TERMINAL_TASK_DESCRIPTION = `Read the status and buffered stdout/stderr of a background task started by StartTerminalTask. "task_id" is the id from StartTerminalTask. Returns status, cwd, command, exit code (when available), stderr, stdout. Read when your next step depends on the task state — not in a blind polling loop.`

export const STOP_TERMINAL_TASK_DESCRIPTION = `Stop a running background task, terminating its process tree. "task_id" is the id from StartTerminalTask. Use to shut down a server/watcher you no longer need or a hung task; don't stop tasks you didn't start.`

export const WRITE_TERMINAL_TASK_DESCRIPTION = `Send input to the stdin of a background task started by StartTerminalTask, e.g. to answer an interactive prompt like "Continue? [y/N]". "task_id" is from StartTerminalTask; "input" is the text; "append_newline" (default true) appends Enter. Read the prompt with ReadTerminalTask first, then send the answer. Never send passwords or secrets.`
