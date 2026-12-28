
import { TERMINAL_NAME } from './tools/terminal'
import { POWERSHELL_NAME } from './tools/powerShell'
import {
  START_TERMINAL_TASK_NAME,
  READ_TERMINAL_TASK_NAME,
  STOP_TERMINAL_TASK_NAME,
  WRITE_TERMINAL_TASK_NAME
} from './tools/terminalTasks'


export function systemReminder(message: string): string {
  return `<system-reminder>\n${message.trim()}\n</system-reminder>`
}


export function dirtyConflictReminder(path: string): string {
  return systemReminder(
    `The file "${path}" has unsaved changes in the editor. Writes are blocked to prevent overwriting the user's work. Ask the user to save the file (or discard their changes) before retrying, or propose a different approach.`
  )
}


export function permissionDeniedReminder(toolName: string): string {
  return systemReminder(
    `The user denied the previous "${toolName}" call. Do not immediately retry the same call with the same arguments — consider why it was denied and choose a different approach (ask for clarification, narrow the change, or stop).`
  )
}


export function truncatedOutputReminder(detail = ''): string {
  const tail = detail ? ` ${detail}` : ''
  return systemReminder(
    `The previous tool output was truncated to fit context.${tail} If you need more, narrow your query (e.g. add a path filter, refine the regex, or read a specific range) instead of asking for the whole thing.`
  )
}

const TERMINAL_TOOL_NAMES = new Set([
  TERMINAL_NAME,
  POWERSHELL_NAME,
  START_TERMINAL_TASK_NAME,
  READ_TERMINAL_TASK_NAME,
  STOP_TERMINAL_TASK_NAME,
  WRITE_TERMINAL_TASK_NAME
])

export function isTerminalToolName(name: string | undefined): boolean {
  return name !== undefined && TERMINAL_TOOL_NAMES.has(name)
}

// 终端输出是在返回前就被裁成末尾若干行的，前文不像文件那样能"指定行范围重读"：
// 说完"被截断了"却不给可行的下一步，模型只会重跑同一条命令、拿回同一段尾部。
export function terminalTruncatedOutputReminder(): string {
  return systemReminder(
    'The terminal output above was truncated; only the tail was kept and the earlier lines are gone. ' +
      'To read them, re-run the command narrowed to a slice (PowerShell: `| Select-Object -Skip 200 -First 200`; POSIX: `| tail -n +201 | head -200`) ' +
      'or redirect the full output to a file and page through it with read_file offset/limit. ' +
      'Re-running the same command unchanged returns the same tail, not more output.'
  )
}
