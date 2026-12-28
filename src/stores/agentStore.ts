import { create } from 'zustand'
import { appStorageKey } from '@shared/appConfig'
import { isReasoningEffort } from '@shared/reasoningEffort'
import type {
  AgentEvent,
  ContextAttachment,
  FileChangeDecision,
  ImageAttachment,
  PermissionDecision,
  UserQuestionResponse,
  ContentReplacementRecord,
  PersistedChatMessage,
  PersistedSession,
  PersistedSessionInProgress,
  PersistedSessionInProgressReason,
  ProviderProfileSummary,
  ReasoningEffort,
  TokenUsage,
  AgentTask
} from '@shared/agentTypes'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useInlineDiffStore } from '@/stores/inlineDiffStore'
import { toast } from '@/stores/toastStore'
import { syncEditorDirtyPaths } from '@/utils/syncEditorSnapshot'
import { pathsEqual } from '@/utils/path'
import { stripForcedInstruction } from '@/components/AgentPanel/slashCommand'


export interface SessionMeta {
  id: string
  title: string
  createdAt: number
  updatedAt: number

  cwd: string | null
  // 本对话绑定的模型 profile id。null/undefined 时回退到全局默认（激活）模型。
  profileId?: string | null
  // 本对话临时覆盖的推理强度。null/undefined 时跟随所用模型配置里的值。
  reasoningEffort?: ReasoningEffort | null
  archived?: boolean
}

const DEFAULT_SESSION_TITLE = '新对话'
const AGENT_PREFS_KEY = appStorageKey('agent-preferences')

type PermissionMode = 'default' | 'acceptEdits'

interface AgentPreferences {
  permissionMode: PermissionMode
  leanMode: boolean
  // 新对话的推理强度预设（首页下拉选的）。null 表示跟随模型配置。
  newSessionReasoningEffort: ReasoningEffort | null
}

const DEFAULT_AGENT_PREFERENCES: AgentPreferences = {
  permissionMode: 'acceptEdits',
  leanMode: false,
  newSessionReasoningEffort: null
}

function loadAgentPreferences(): AgentPreferences {
  try {
    const raw = localStorage.getItem(AGENT_PREFS_KEY)
    if (!raw) return { ...DEFAULT_AGENT_PREFERENCES }
    const parsed = JSON.parse(raw) as Partial<AgentPreferences>
    return {
      // 自动审批固定开启（界面上已不再提供关闭开关），忽略历史存下的 'default'。
      permissionMode: 'acceptEdits',
      leanMode: typeof parsed.leanMode === 'boolean' ? parsed.leanMode : DEFAULT_AGENT_PREFERENCES.leanMode,
      newSessionReasoningEffort: isReasoningEffort(parsed.newSessionReasoningEffort)
        ? parsed.newSessionReasoningEffort
        : null
    }
  } catch {
    return { ...DEFAULT_AGENT_PREFERENCES }
  }
}

function saveAgentPreferences(patch: Partial<AgentPreferences>): void {
  try {
    const next = { ...loadAgentPreferences(), ...patch }
    localStorage.setItem(AGENT_PREFS_KEY, JSON.stringify(next))
  } catch {
    
  }
}

function deriveTitle(text: string): string {
  const stripped = stripForcedInstruction(text).body
  const firstLine = stripped.trim().split(/\r?\n/)[0]?.trim() ?? ''
  if (!firstLine) return DEFAULT_SESSION_TITLE
  return firstLine.length > 30 ? firstLine.slice(0, 30) + '…' : firstLine
}


const hydratedMain = new Set<string>(['default'])

// 启动时只预加载了最近若干个会话的消息，其余会话的消息体还在磁盘上，
// 由 ensureSessionHydrated 在首次切过去/发送/导出时补齐。
const unloadedMessages = new Set<string>()
// 同一会话的按需加载去重（切换、发送可能同时触发）。
const hydrating = new Map<string, Promise<boolean>>()

function revertFailMessage(reason?: string): string {
  switch (reason) {
    case 'dirty':
      return '该文件有未保存的改动，已取消操作，请先保存或放弃改动'
    case 'not_found':
      return '该变更已不可撤销（可能因会话重启或已被清理）'
    default:
      return '操作失败，请重试'
  }
}

function interruptedNotice(reason?: PersistedSessionInProgressReason): string {
  switch (reason) {
    case 'tool_running':
      return '上次会话在工具执行过程中异常中断。你可以继续提问，让 Agent 基于当前文件状态接着处理。'
    case 'permission_pending':
      return '上次会话在等待权限确认时异常中断。原权限请求已失效，如需继续请重新发送指令。'
    case 'question_pending':
      return '上次会话在等待你的回答时异常中断。如需继续，请直接补充回答或重新发送指令。'
    case 'file_change_pending':
      return '上次会话在文件变更确认过程中异常中断。请先检查当前文件状态，再决定是否继续。'
    case 'thinking':
    case 'streaming':
    case 'backend_checkpoint':
    default:
      return '上次会话在生成过程中异常中断。已保留可恢复的中间记录，可继续提问让 Agent 接着处理。'
  }
}

function inProgressReasonFromEvent(event: AgentEvent): PersistedSessionInProgressReason | null {
  switch (event.type) {
    case 'text_delta':
    case 'image_progress':
    case 'subagent_delta':
      return 'streaming'
    case 'thinking_delta':
      return 'thinking'
    case 'tool_call_start':
    case 'tool_call_delta':
    case 'tool_call_progress':
    case 'subagent_start':
    case 'subagent_tool_start':
      return 'tool_running'
    case 'tool_call_result':
      return event.status === 'pending' ? 'tool_running' : 'streaming'
    case 'subagent_tool_result':
    case 'subagent_end':
      return 'streaming'
    case 'permission_request':
      return 'permission_pending'
    case 'user_question':
      return 'question_pending'
    case 'file_change_proposed':
      return 'file_change_pending'
    case 'file_change_applied':
    case 'file_change_rejected':
    case 'permission_resolved':
    case 'user_question_resolved':
    case 'workspace_root_changed':
    case 'notice':
    case 'warning':
    case 'context_estimate':
    case 'turn_start':
      return 'streaming'
    default:
      return null
  }
}

function recoverSubagent(subagent: SubagentTabView): SubagentTabView {
  if (subagent.status !== 'running') return subagent
  return {
    ...subagent,
    status: 'error',
    failureSummary: subagent.failureSummary ?? '上次运行异常中断',
    messages: subagent.messages.map(recoverInterruptedMessage)
  }
}

function recoverInterruptedMessage(message: ChatMessageView): ChatMessageView {
  if (message.role === 'assistant' && message.streaming) {
    return { ...message, streaming: false, interrupted: true, stopped: true }
  }
  if (message.role === 'tool' && (message.toolStatus === 'running' || message.toolStatus === 'background' || message.toolStatus === 'deferred')) {
    return { ...message, toolStatus: 'interrupted', toolResult: message.toolResult ?? '上次运行异常中断，工具执行状态未知。' }
  }
  if (message.role === 'permission' && message.permissionStatus === 'pending') {
    return { ...message, permissionStatus: 'deny', interrupted: true }
  }
  if (message.role === 'question' && message.questionStatus === 'pending') {
    return { ...message, questionStatus: 'cancelled', interrupted: true }
  }
  if (message.role === 'filechange' && message.fileStatus === 'streaming') {
    return { ...message, fileStatus: 'interrupted', interrupted: true }
  }
  if (message.role === 'subagent' && message.subagent) {
    return { ...message, subagent: recoverSubagent(message.subagent) }
  }
  return message
}

function recoverPersistedMessages(messages: ChatMessageView[], inProgress?: PersistedSessionInProgress | null): ChatMessageView[] {
  const recovered = messages.map(recoverInterruptedMessage)
  if (!inProgress) return recovered
  const hasNotice = recovered.some((m) => m.role === 'notice' && m.turnId === inProgress.turnId && m.interrupted)
  if (hasNotice) return recovered
  return [
    ...recovered,
    {
      id: `interrupted-${inProgress.turnId}`,
      role: 'notice',
      turnId: inProgress.turnId,
      content: interruptedNotice(inProgress.reason),
      interrupted: true
    }
  ]
}

// 单卡片撤销/取消撤销的进行中锁：同一 changeId 的 IPC 未返回前禁止重入，
// 避免用户快速连点导致乐观 UI 状态与磁盘实际写入顺序交错、最终不一致。
const fileChangeInFlight = new Set<string>()

export interface SubagentTabView {
  id: string
  title: string
  status: 'running' | 'completed' | 'error'
  messages: ChatMessageView[]
  usage?: TokenUsage
  durationMs?: number
  failureSummary?: string
  
  background?: boolean
  
  handedBack?: boolean
  
  subagentType?: string
  
  readOnly?: boolean
  
  model?: string
}

export interface ChatMessageView {
  id: string
  role: 'user' | 'assistant' | 'error' | 'tool' | 'permission' | 'question' | 'filechange' | 'notice' | 'subagent'
  content: string
  thinking?: string
  
  streaming?: boolean
  
  stopped?: boolean
  interrupted?: boolean
  
  errorCode?: string
  
  toolName?: string
  toolStatus?: 'running' | 'background' | 'deferred' | 'done' | 'error' | 'interrupted'
  toolArgs?: Record<string, unknown>
  toolResult?: string
  toolProgress?: string[]
  
  toolStream?: string
  backgroundId?: string
  deferredId?: string
  toolTruncated?: boolean
  toolDurationMs?: number
  
  toolStartedAt?: number
  
  permissionStatus?: 'pending' | 'allow' | 'deny'
  permissionCommand?: string
  
  questionStatus?: 'pending' | 'answered' | 'cancelled'
  questionSuggestions?: string[]
  
  questionPreviewImageId?: string
  structuredQuestions?: import('@shared/agentTypes').AskUserQuestionItem[]
  questionAnswer?: string
  questionAnswers?: Record<string, string>
  questionTimedOut?: boolean
  
  filePath?: string
  fileDiff?: string
  fileStatus?: 'streaming' | 'proposed' | 'applied' | 'rejected' | 'reverted' | 'interrupted'
  fileChangeCallId?: string
  // 后端 fileChangeHistory 是否持有该变更的可撤销快照（仅本次运行内有效）。
  // 重启 / 切换会话后从磁盘恢复的卡片不会带此标记，撤销按钮因此不显示，
  // 避免点击一个后端已无记录的“假撤销”按钮。
  fileRevertable?: boolean
  
  turnId?: string
  
  images?: ImageAttachment[]
  
  // 模型流式生成图片时的中间预览（按 index → data URL）。最终图落盘后写入 content markdown。
  partialImages?: Record<number, string>
  
  subagent?: SubagentTabView
  
  subagentCallId?: string
}

// Agent 执行期间用户后续输入的消息：按会话缓冲，当前回合结束后自动逐条发出。
export interface QueuedMessage {
  id: string
  text: string
  attachments?: ContextAttachment[]
  images?: ImageAttachment[]
  createdAt: number
}

export interface SessionQueue {
  items: QueuedMessage[]
  // 用户主动「停止」或回合异常结束时冻结队列，避免喊停后仍继续下一轮。
  paused: boolean
}

interface AgentState {
  messages: ChatMessageView[]
  
  sessions: SessionMeta[]
  
  currentSessionId: string
  
  currentWorkspaceId: string | null
  
  openTabs: string[]
  
  sessionMessages: Record<string, ChatMessageView[]>
  // 正在按需读盘补齐消息的会话（避免刚切过去就闪一下空状态占位）。
  sessionMessagesLoading: Record<string, boolean>
  
  sessionCanRevert: Record<string, boolean>
  
  tasks: AgentTask[]
  
  sessionTasks: Record<string, AgentTask[]>
  
  permissionMode: PermissionMode
  leanMode: boolean
  // 新对话的推理强度预设（首页下拉）。null 表示跟随所用模型配置里的值。
  newSessionReasoningEffort: ReasoningEffort | null
  streaming: boolean
  currentTurnId: string | null
  
  currentAssistantId: string | null
  
  sessionStreaming: Record<string, { streaming: boolean; turnId: string | null; assistantId: string | null }>
  
  sessionAttention: Record<string, boolean>
  
  canRevert: boolean
  activeProfile: ProviderProfileSummary | null
  
  lastTokenUsage: TokenUsage | null
  
  sessionTokenUsage: Record<string, TokenUsage | null>
  
  sessionQueues: Record<string, SessionQueue>
  
  lastUserText: string | null
  initialized: boolean

  init: () => void
  loadSessions: () => Promise<void>

  loadAllSessions: () => Promise<void>
  // 该会话是否有内容可展示。启动时未预加载消息的旧会话按有内容处理（无消息的会话不会被持久化）。
  hasSessionMessages: (id: string) => boolean
  // 取某会话的完整消息；尚未按需加载时先读盘补齐，用于导出等需要全量消息的场景。
  getSessionMessages: (id: string) => Promise<ChatMessageView[]>

  setWorkspace: (workspaceId: string | null) => Promise<void>
  newSession: (cwd?: string | null) => void
  switchSession: (id: string) => void
  deleteSession: (id: string) => void
  archiveSession: (id: string, archived: boolean) => void
  renameSession: (id: string, title: string) => void
  // 把某个对话绑定到指定模型 profile。传 null 表示跟随全局默认模型。
  setSessionProfile: (id: string, profileId: string | null) => void
  // 设置某个对话的推理强度覆盖；传 null 恢复「跟随模型配置」。
  setSessionReasoningEffort: (id: string, effort: ReasoningEffort | null) => void
  
  openSessionTab: (id: string) => void
  
  closeSessionTab: (id: string) => void
  setLeanMode: (v: boolean) => void
  // 设置新对话的推理强度预设（首页下拉）；传 null 恢复「跟随模型」。
  setNewSessionReasoningEffort: (v: ReasoningEffort | null) => void
  revert: () => Promise<void>
  refreshActiveProfile: () => Promise<void>
  sendMessage: (text: string, attachments?: ContextAttachment[], images?: ImageAttachment[]) => Promise<void>
  regenerate: (assistantMessageId: string) => Promise<void>
  editAndResend: (userMessageId: string, newText: string) => Promise<void>
  stop: () => void
  retry: () => void
  clear: () => void
  compactContext: () => Promise<void>
  // 执行中输入的消息进入当前会话队列；空闲时会立即发出。
  enqueueMessage: (text: string, attachments?: ContextAttachment[], images?: ImageAttachment[]) => void
  removeQueuedMessage: (id: string) => void
  clearQueue: () => void
  resumeQueue: () => void
  respondPermission: (requestId: string, decision: PermissionDecision) => void
  respondUserQuestion: (requestId: string, response: UserQuestionResponse) => void
  respondFileChange: (changeId: string, decision: FileChangeDecision) => void
  revertFileChange: (changeId: string) => Promise<void>
  redoFileChange: (changeId: string) => Promise<void>
  
  handBackSubagent: (subagentId: string) => void
  applyEvent: (event: AgentEvent) => void
}

function uuid(): string {
  return crypto.randomUUID()
}


function summarizeArgs(args: Record<string, unknown>): string {
  const parts = Object.entries(args).map(
    ([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`
  )
  const s = parts.join(', ')
  return s.length > 200 ? s.slice(0, 200) + '…' : s
}


export function toolHeadlineArg(toolName: string | undefined, args?: Record<string, unknown>): string {
  if (!args) return ''
  const pick = (key: string): string | null => {
    const v = args[key]
    return typeof v === 'string' && v.length > 0 ? v : null
  }
  switch (toolName) {
    case 'read_file':
    case 'write_file':
    case 'edit_file':
    case 'delete_file':
      return pick('path') ?? ''
    case 'list_dir':
      return pick('path') ?? '工作区根目录'
    case 'grep': {
      const q = pick('query') ?? ''
      const p = pick('path')
      return p ? `${q}  in ${p}` : q
    }
    case 'run_terminal_cmd':
      return pick('command') ?? ''
    case 'run_subagent':
      return pick('description') ?? pick('task') ?? ''
    default:
      return summarizeArgs(args)
  }
}

function pickString(args: Record<string, unknown>, key: string): string | null {
  const value = args[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function previewDiffFromContent(content: string): string {
  if (content.length === 0) return '+正在生成文件内容…'
  const lines = content.split(/\r?\n/)
  const capped = lines.slice(0, 220)
  const body = capped.map((line) => `+${line}`).join('\n')
  return capped.length < lines.length ? `${body}\n+…（内容仍在生成，预览已截断）` : body
}

function previewDiffFromEdit(args: Record<string, unknown>): string {
  const oldText = pickString(args, 'old_string') ?? ''
  const newText = pickString(args, 'new_string') ?? ''
  const oldLines = oldText ? oldText.split(/\r?\n/).slice(0, 80).map((line) => `-${line}`) : []
  const newLines = newText ? newText.split(/\r?\n/).slice(0, 120).map((line) => `+${line}`) : []
  return [...oldLines, ...newLines].join('\n') || '+正在生成修改预览…'
}

function isStreamingFileTool(toolName: string | undefined): toolName is 'write_file' | 'edit_file' {
  return toolName === 'write_file' || toolName === 'edit_file'
}

function normalizePathForCompare(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.?\//, '').toLowerCase()
}

function pathsLikelyMatch(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  const left = normalizePathForCompare(a)
  const right = normalizePathForCompare(b)
  return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`)
}

function previewFileChangeFromArgs(
  toolName: string | undefined,
  args: Record<string, unknown>,
  callId: string,
  turnId: string
): ChatMessageView | null {
  if (!isStreamingFileTool(toolName)) return null
  const path = pickString(args, 'path')
  return {
    id: `preview-${callId}`,
    role: 'filechange',
    turnId,
    filePath: path ?? '',
    fileDiff: toolName === 'write_file'
      ? previewDiffFromContent(pickString(args, 'content') ?? '')
      : previewDiffFromEdit(args),
    fileStatus: 'streaming',
    fileChangeCallId: callId,
    content: ''
  }
}

function previewFileChangeFromToolStart(
  event: Extract<AgentEvent, { type: 'tool_call_start' }>
): ChatMessageView | null {
  return previewFileChangeFromArgs(event.name, event.args, event.callId, event.turnId)
}

function tryParseArgsText(argsText: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(argsText) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function decodeJsonStringPrefix(raw: string): string {
  let candidate = raw
  while (candidate.endsWith('\\')) candidate = candidate.slice(0, -1)
  try {
    return JSON.parse(`"${candidate.replace(/"/g, '\\"')}"`) as string
  } catch {
    return candidate
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
  }
}

function extractJsonStringPrefix(argsText: string, key: string): string | null {
  const keyMatch = new RegExp(`"${key}"\\s*:\\s*"`).exec(argsText)
  if (!keyMatch) return null
  let raw = ''
  let escaping = false
  for (let i = keyMatch.index + keyMatch[0].length; i < argsText.length; i++) {
    const ch = argsText[i]
    if (escaping) {
      raw += `\\${ch}`
      escaping = false
      continue
    }
    if (ch === '\\') {
      escaping = true
      continue
    }
    if (ch === '"') break
    raw += ch
  }
  return decodeJsonStringPrefix(raw)
}

function argsFromToolDelta(event: Extract<AgentEvent, { type: 'tool_call_delta' }>): Record<string, unknown> {
  const parsed = tryParseArgsText(event.argsText)
  if (parsed) return parsed

  const args: Record<string, unknown> = {}
  for (const key of ['path', 'content', 'old_string', 'new_string']) {
    const value = extractJsonStringPrefix(event.argsText, key)
    if (value != null) args[key] = value
  }
  return args
}

function inferFileToolName(
  explicitName: string | undefined,
  args: Record<string, unknown>
): string | undefined {
  if (explicitName === 'write_file' || explicitName === 'edit_file') return explicitName
  if (typeof args.content === 'string') return 'write_file'
  if (typeof args.old_string === 'string' || typeof args.new_string === 'string') return 'edit_file'
  return explicitName
}


interface SessionRuntime {
  messages: ChatMessageView[]
  streaming: boolean
  turnId: string | null
  assistantId: string | null
  canRevert: boolean
}

function hasPendingAttention(messages: ChatMessageView[]): boolean {
  return messages.some(
    (m) =>
      (m.role === 'permission' && m.permissionStatus === 'pending') ||
      (m.role === 'question' && m.questionStatus === 'pending')
  )
}

function reduceSessionEvent(rt: SessionRuntime, event: AgentEvent): SessionRuntime {
  const finalizeStreaming = (msgs: ChatMessageView[]): ChatMessageView[] =>
    msgs.map((m) => (m.id === rt.assistantId ? { ...m, streaming: false } : m))

  switch (event.type) {
    case 'turn_start':
      return { ...rt, streaming: true, turnId: event.turnId, assistantId: null }
    case 'text_delta': {
      if (rt.assistantId) {
        return {
          ...rt,
          messages: rt.messages.map((m) =>
            m.id === rt.assistantId ? { ...m, content: m.content + event.content } : m
          )
        }
      }
      const newId = uuid()
      return {
        ...rt,
        assistantId: newId,
        messages: [
          ...rt.messages,
          { id: newId, role: 'assistant', content: event.content, streaming: true, turnId: event.turnId }
        ]
      }
    }
    case 'workspace_root_changed':
      return {
        ...rt,
        messages: [
          ...rt.messages,
          {
            id: uuid(),
            role: 'notice',
            turnId: event.turnId,
            content: event.workspaceRoot
              ? `当前 Agent session 工作区已切换到：${event.workspaceRoot}`
              : '当前 Agent session 工作区覆盖已清除。'
          }
        ]
      }
    case 'thinking_delta': {
      if (rt.assistantId) {
        return {
          ...rt,
          messages: rt.messages.map((m) =>
            m.id === rt.assistantId ? { ...m, thinking: (m.thinking ?? '') + event.content } : m
          )
        }
      }
      const newId = uuid()
      return {
        ...rt,
        assistantId: newId,
        messages: [
          ...rt.messages,
          {
            id: newId,
            role: 'assistant',
            content: '',
            thinking: event.content,
            streaming: true,
            turnId: event.turnId
          }
        ]
      }
    }
    case 'image_progress': {
      const targetId = rt.assistantId
      if (targetId) {
        return {
          ...rt,
          messages: rt.messages.map((m) =>
            m.id === targetId ? { ...m, partialImages: { ...(m.partialImages ?? {}), [event.index]: event.dataUrl } } : m
          )
        }
      }
      const newId = uuid()
      return {
        ...rt,
        assistantId: newId,
        messages: [
          ...rt.messages,
          { id: newId, role: 'assistant', content: '', streaming: true, turnId: event.turnId, partialImages: { [event.index]: event.dataUrl } }
        ]
      }
    }
    case 'tool_call_delta': {
      const args = argsFromToolDelta(event)
      const toolName = inferFileToolName(event.name, args)
      const preview = previewFileChangeFromArgs(toolName, args, event.callId, event.turnId)
      if (!preview) return rt
      const messages = finalizeStreaming(rt.messages)
      const existingIdx = messages.findIndex(
        (m) => m.role === 'filechange' && m.fileStatus === 'streaming' && m.fileChangeCallId === event.callId
      )
      if (existingIdx !== -1) {
        const copy = [...messages]
        copy[existingIdx] = { ...copy[existingIdx], filePath: preview.filePath, fileDiff: preview.fileDiff }
        return { ...rt, assistantId: null, messages: copy }
      }
      return { ...rt, assistantId: null, messages: [...messages, preview] }
    }
    case 'tool_call_start': {
      const alreadyHasPreview = rt.messages.some(
        (m) => m.role === 'filechange' && m.fileStatus === 'streaming' && m.fileChangeCallId === event.callId
      )
      let preview = previewFileChangeFromToolStart(event)
      if (!preview && !alreadyHasPreview && (event.name === 'write_file' || event.name === 'edit_file')) {
        const path = pickString(event.args as Record<string, unknown>, 'path')
        preview = {
          id: `preview-${event.callId}`,
          role: 'filechange',
          turnId: event.turnId,
          filePath: path ?? '',
          fileDiff: '+正在生成…',
          fileStatus: 'streaming',
          fileChangeCallId: event.callId,
          content: ''
        }
      }
      return {
        ...rt,
        assistantId: null,
        messages: [
          ...finalizeStreaming(rt.messages),
          {
            id: event.callId,
            role: 'tool',
            turnId: event.turnId,
            toolName: event.name,
            toolStatus: 'running',
            toolArgs: event.args,
            toolStartedAt: Date.now(),
            content: summarizeArgs(event.args)
          },
          ...(preview && !alreadyHasPreview ? [preview] : [])
        ]
      }
    }
    case 'tool_call_progress':
      return {
        ...rt,
        messages: rt.messages.map((m) => {
          if (m.id !== event.callId || m.role !== 'tool') return m
          const nextProgress = event.message
            ? [...(m.toolProgress ?? []), event.message].slice(-20)
            : m.toolProgress
          const nextStream =
            event.chunk !== undefined
              ? ((m.toolStream ?? '') + event.chunk).slice(-32_000)
              : m.toolStream
          return {
            ...m,
            toolStatus: event.status === 'error'
              ? 'error'
              : event.status === 'completed'
                ? m.toolStatus ?? 'running'
                : event.backgroundId ?? event.deferredId
                  ? 'background'
                  : 'running',
            toolProgress: nextProgress,
            toolStream: nextStream,
            backgroundId: event.backgroundId ?? m.backgroundId,
            deferredId: event.deferredId ?? m.deferredId
          }
        })
      }
    case 'subagent_start': {
      const existing = rt.messages.find((m) => m.id === event.subagentId && m.role === 'subagent')
      const promptMessage: ChatMessageView = {
        id: `${event.subagentId}-prompt-${event.turnId}`,
        role: 'user',
        turnId: event.turnId,
        content: event.task
      }
      if (existing) {
        return {
          ...rt,
          messages: rt.messages.map((m) => {
            if (m.id !== event.subagentId || m.role !== 'subagent' || !m.subagent) return m
            const finalized = m.subagent.messages.map((im) => (im.streaming ? { ...im, streaming: false } : im))
            return {
              ...m,
              turnId: event.turnId,
              content: event.description,
              subagentCallId: event.callId,
              subagent: {
                ...m.subagent,
                title: event.description,
                status: 'running',
                background: event.background ?? m.subagent.background,
                subagentType: event.subagentType ?? m.subagent.subagentType,
                readOnly: event.readOnly ?? m.subagent.readOnly,
                model: event.model ?? m.subagent.model,
                messages: [...finalized, promptMessage]
              }
            }
          })
        }
      }
      return {
        ...rt,
        messages: [
          ...rt.messages,
          {
            id: event.subagentId,
            role: 'subagent',
            turnId: event.turnId,
            content: event.description,
            subagentCallId: event.callId,
            subagent: {
              id: event.subagentId,
              title: event.description,
              status: 'running',
              background: event.background,
              subagentType: event.subagentType,
              readOnly: event.readOnly,
              model: event.model,
              messages: [promptMessage]
            }
          }
        ]
      }
    }
    case 'subagent_delta':
      return {
        ...rt,
        messages: rt.messages.map((m) => {
          if (m.id !== event.subagentId || m.role !== 'subagent' || !m.subagent) return m
          const inner = [...m.subagent.messages]
          const last = inner[inner.length - 1]
          if (last?.role === 'assistant' && last.streaming) {
            inner[inner.length - 1] = { ...last, content: last.content + event.content }
          } else {
            inner.push({
              id: `${event.subagentId}-assistant-${inner.length}`,
              role: 'assistant',
              turnId: event.turnId,
              content: event.content,
              streaming: true
            })
          }
          return { ...m, subagent: { ...m.subagent, messages: inner } }
        })
      }
    case 'subagent_tool_start':
      return {
        ...rt,
        messages: rt.messages.map((m) => {
          if (m.id !== event.subagentId || m.role !== 'subagent' || !m.subagent) return m
          const inner = m.subagent.messages.map((im) => (im.streaming ? { ...im, streaming: false } : im))
          inner.push({
            id: `${event.subagentId}-${event.callId}`,
            role: 'tool',
            turnId: event.turnId,
            toolName: event.name,
            toolStatus: 'running',
            toolArgs: event.args,
            toolStartedAt: Date.now(),
            content: summarizeArgs(event.args)
          })
          return { ...m, subagent: { ...m.subagent, messages: inner } }
        })
      }
    case 'subagent_tool_result':
      return {
        ...rt,
        messages: rt.messages.map((m) => {
          if (m.id !== event.subagentId || m.role !== 'subagent' || !m.subagent) return m
          return {
            ...m,
            subagent: {
              ...m.subagent,
              messages: m.subagent.messages.map((im) => {
                if (im.id !== `${event.subagentId}-${event.callId}`) return im
                const duration = event.durationMs ?? (im.toolStartedAt !== undefined ? Date.now() - im.toolStartedAt : undefined)
                if (event.fileDiff && event.filePath && !event.isError) {
                  return {
                    ...im,
                    role: 'filechange',
                    filePath: event.filePath,
                    fileDiff: event.fileDiff,
                    fileStatus: 'applied',
                    fileChangeCallId: event.callId,
                    content: ''
                  }
                }
                return {
                  ...im,
                  toolStatus: event.isError ? 'error' : 'done',
                  toolResult: event.result,
                  toolTruncated: event.truncated,
                  toolDurationMs: duration
                }
              })
            }
          }
        })
      }
    case 'subagent_end':
      return {
        ...rt,
        messages: rt.messages.map((m) => {
          if (m.id !== event.subagentId || m.role !== 'subagent' || !m.subagent) return m
          const finalizedMessages = m.subagent.messages.map((im) => (im.streaming ? { ...im, streaming: false } : im))
          const last = finalizedMessages[finalizedMessages.length - 1]
          const shouldAppendFinal =
            event.status === 'error' ||
            !(last?.role === 'assistant' && last.content.trim() === event.finalText.trim())
          return {
            ...m,
            subagent: {
              ...m.subagent,
              status: event.status,
              usage: event.usage,
              durationMs: event.durationMs,
              failureSummary: event.failureSummary,
              background: event.background ?? m.subagent.background,
              messages: shouldAppendFinal
                ? [
                    ...finalizedMessages,
                    {
                      id: `${event.subagentId}-final-${event.turnId}`,
                      role: event.status === 'error' ? 'error' : 'assistant',
                      turnId: event.turnId,
                      content: event.finalText
                    }
                  ]
                : finalizedMessages
            }
          }
        })
      }
    case 'tool_call_result': {
      const isError = !!(event.isError || event.status === 'error')
      return {
        ...rt,
        messages: rt.messages
          .filter((m) => {
            if (m.role === 'filechange' && m.fileStatus === 'streaming' && m.fileChangeCallId === event.callId) {
              return !isError
            }
            return true
          })
          .map((m) => {
            if (m.id !== event.callId) return m
            const duration = event.durationMs ?? (m.toolStartedAt !== undefined ? Date.now() - m.toolStartedAt : undefined)
            return {
              ...m,
              toolStatus: event.status === 'pending' ? 'background' : isError ? 'error' : 'done',
              toolResult: event.result,
              toolTruncated: event.truncated,
              toolDurationMs: event.status === 'pending' ? m.toolDurationMs : duration,
              backgroundId: event.backgroundId ?? m.backgroundId,
              deferredId: event.deferredId ?? m.deferredId
            }
          })
      }
    }
    case 'permission_request':
      return {
        ...rt,
        assistantId: null,
        messages: [
          ...finalizeStreaming(rt.messages),
          {
            id: event.requestId,
            role: 'permission',
            turnId: event.turnId,
            toolName: event.tool,
            content: event.summary,
            permissionStatus: 'pending',
            permissionCommand: event.details?.command
          }
        ]
      }
    case 'permission_resolved':
      return {
        ...rt,
        messages: rt.messages.map((m) =>
          m.id === event.requestId ? { ...m, permissionStatus: event.decision } : m
        )
      }
    case 'user_question':
      return {
        ...rt,
        assistantId: null,
        messages: [
          ...finalizeStreaming(rt.messages),
          {
            id: event.requestId,
            role: 'question',
            turnId: event.turnId,
            content: event.question,
            questionStatus: 'pending',
            questionSuggestions: event.suggestions,
            questionPreviewImageId: event.previewImageId,
            structuredQuestions: event.structuredQuestions
          }
        ]
      }
    case 'user_question_resolved':
      return {
        ...rt,
        messages: rt.messages.map((m) =>
          m.id === event.requestId
            ? {
                ...m,
                questionStatus: event.cancelled ? ('cancelled' as const) : ('answered' as const),
                questionAnswer: event.answer,
                questionAnswers: event.answers,
                questionTimedOut: event.timedOut
              }
            : m
        )
      }
    case 'file_change_proposed': {
      const messages = finalizeStreaming(rt.messages)
      const previewIdx = messages.findIndex(
        (m) =>
          m.role === 'filechange' &&
          m.fileStatus === 'streaming' &&
          (m.fileChangeCallId === event.callId || pathsLikelyMatch(m.filePath, event.path))
      )
      const finalChange: ChatMessageView = {
        id: event.changeId,
        role: 'filechange',
        turnId: event.turnId,
        filePath: event.path,
        fileDiff: event.diff,
        fileStatus: 'proposed',
        content: ''
      }
      if (previewIdx !== -1) {
        const copy = [...messages]
        copy[previewIdx] = finalChange
        return { ...rt, assistantId: null, messages: copy }
      }
      return { ...rt, assistantId: null, messages: [...messages, finalChange] }
    }
    case 'file_change_applied':
    case 'file_change_rejected': {
      const status: 'applied' | 'rejected' =
        event.type === 'file_change_applied' ? 'applied' : 'rejected'
      const changeId = event.type === 'file_change_applied' ? event.changeId : undefined
      // 优先按 changeId 精确匹配（同回合多次改同一文件时更可靠），回退到 path 倒序匹配。
      let realIdx = changeId
        ? rt.messages.findIndex(
            (m) => m.role === 'filechange' && m.id === changeId && m.fileStatus === 'proposed'
          )
        : -1
      if (realIdx === -1) {
        const idx = [...rt.messages]
          .reverse()
          .findIndex((m) => m.role === 'filechange' && m.filePath === event.path && m.fileStatus === 'proposed')
        realIdx = idx === -1 ? -1 : rt.messages.length - 1 - idx
      }
      // 仅当后端带回 changeId（即 fileChangeHistory 已登记可撤销快照）时，
      // 才把卡片标记为可撤销。子 agent / 删除类操作不带 changeId，不会显示撤销按钮。
      const revertable = status === 'applied' && !!changeId
      const messages = rt.messages.map((m, i) =>
        i === realIdx ? { ...m, fileStatus: status, fileRevertable: revertable } : m
      )
      return { ...rt, messages, canRevert: status === 'applied' ? true : rt.canRevert }
    }
    case 'notice':
      return {
        ...rt,
        messages: [
          ...rt.messages,
          { id: uuid(), role: 'notice', content: event.message, turnId: event.turnId }
        ]
      }
    case 'warning':
      return {
        ...rt,
        messages: rt.messages.map((m) => (m.id === rt.assistantId ? { ...m, stopped: true } : m))
      }
    case 'error':
      return {
        ...rt,
        streaming: false,
        turnId: null,
        assistantId: null,
        messages: [
          ...rt.messages
            .filter((m) => !(m.role === 'filechange' && m.fileStatus === 'streaming'))
            .filter((m) => !(m.id === rt.assistantId && m.role === 'assistant' && m.content === ''))
            .map((m) => (m.id === rt.assistantId ? { ...m, streaming: false } : m)),
          { id: uuid(), role: 'error', content: event.message, errorCode: event.code }
        ]
      }
    case 'turn_end':
      return {
        ...rt,
        streaming: false,
        turnId: null,
        assistantId: null,
        messages: rt.messages
          .filter((m) => !(m.role === 'filechange' && m.fileStatus === 'streaming'))
          .map((m) => (m.streaming ? { ...m, streaming: false } : m))
      }
    default:
      return rt
  }
}


function reconstructHistory(messages: ChatMessageView[]): PersistedChatMessage[] {
  const out: PersistedChatMessage[] = []
  for (const m of messages) {
    if (m.role === 'user' && m.content.trim()) out.push({ role: 'user', content: m.content })
    else if (m.role === 'assistant' && m.content.trim())
      out.push({ role: 'assistant', content: m.content })
  }
  return out
}

function extractContentReplacementRecords(messages: ChatMessageView[]): ContentReplacementRecord[] {
  const records: ContentReplacementRecord[] = []
  for (const m of messages) {
    if (m.role === 'tool' && m.toolStatus === 'done') {
      records.push({
        kind: 'tool-result',
        toolUseId: m.id,
        ...(m.toolTruncated && typeof m.toolResult === 'string' ? { replacement: m.toolResult } : {})
      })
    }
  }
  return records
}

export const useAgentStore = create<AgentState>((set, get) => {
  const initialPreferences = loadAgentPreferences()

  const turnSessionMap = new Map<string, string>()
  const turnStartedAt = new Map<string, number>()
  const persistTimers = new Map<string, ReturnType<typeof setTimeout>>()

  const stashCurrentSessionState = (s: AgentState): Pick<AgentState, 'sessionMessages' | 'sessionCanRevert' | 'sessionTasks' | 'sessionStreaming' | 'sessionTokenUsage'> => {
    const sessionStreaming = { ...s.sessionStreaming }
    if (!s.currentSessionId) {
      return {
        sessionMessages: s.sessionMessages,
        sessionCanRevert: s.sessionCanRevert,
        sessionTasks: s.sessionTasks,
        sessionStreaming,
        sessionTokenUsage: s.sessionTokenUsage
      }
    }
    if (s.streaming) {
      sessionStreaming[s.currentSessionId] = {
        streaming: true,
        turnId: s.currentTurnId,
        assistantId: s.currentAssistantId
      }
    } else {
      delete sessionStreaming[s.currentSessionId]
    }
    return {
      sessionMessages: { ...s.sessionMessages, [s.currentSessionId]: s.messages },
      sessionCanRevert: { ...s.sessionCanRevert, [s.currentSessionId]: s.canRevert },
      sessionTasks: { ...s.sessionTasks, [s.currentSessionId]: s.tasks },
      sessionStreaming,
      sessionTokenUsage: { ...s.sessionTokenUsage, [s.currentSessionId]: s.lastTokenUsage }
    }
  }

  // 确保后端引擎已加载该会话（含文件变更快照）。重启后首次撤销/取消撤销前必须调用，
  // 否则后端 fileChangeHistory 为空，会返回 not_found。
  // 启动时被跳过消息加载的会话，也在这里一并把渲染端可用的消息补齐。
  // 返回 true 表示消息已就位。
  const ensureSessionHydrated = async (sessionId: string): Promise<boolean> => {
    if (hydratedMain.has(sessionId) && !unloadedMessages.has(sessionId)) return true
    const inflight = hydrating.get(sessionId)
    if (inflight) return inflight
    const needsMessages = unloadedMessages.has(sessionId)
    if (needsMessages) {
      set((s) => ({ sessionMessagesLoading: { ...s.sessionMessagesLoading, [sessionId]: true } }))
    }
    const task = (async () => {
      try {
        const persisted = await window.lc.aiLoadSession(sessionId)
        hydratedMain.add(sessionId)
        if (!unloadedMessages.has(sessionId)) return true
        unloadedMessages.delete(sessionId)
        const msgs = recoverPersistedMessages(
          (persisted?.messages as ChatMessageView[]) ?? [],
          persisted?.inProgress
        )
        const tasks = persisted?.tasks ?? []
        const tokenUsage = persisted?.tokenUsage ?? null
        set((s) => ({
          sessionMessages: { ...s.sessionMessages, [sessionId]: msgs },
          sessionTasks: { ...s.sessionTasks, [sessionId]: tasks },
          sessionTokenUsage: { ...s.sessionTokenUsage, [sessionId]: tokenUsage },
          ...(s.currentSessionId === sessionId
            ? { messages: msgs, tasks, lastTokenUsage: tokenUsage }
            : {})
        }))
        return true
      } catch {
        hydratedMain.delete(sessionId)
        return false
      } finally {
        hydrating.delete(sessionId)
        if (needsMessages) {
          set((s) => {
            const next = { ...s.sessionMessagesLoading }
            delete next[sessionId]
            return { sessionMessagesLoading: next }
          })
        }
      }
    })()
    hydrating.set(sessionId, task)
    return task
  }

  const persistCurrent = (): void => {
    const s = get()
    const meta = s.sessions.find((m) => m.id === s.currentSessionId)
    if (!meta || s.messages.length === 0) return
    const record: PersistedSession = {
      id: meta.id,
      title: meta.title,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      workspaceId: meta.cwd ?? null,
      profileId: meta.profileId ?? null,
      archived: meta.archived ?? false,
      reasoningEffort: meta.reasoningEffort ?? null,
      messages: s.messages,
      history: reconstructHistory(s.messages),
      tasks: s.tasks,
      replacementRecords: extractContentReplacementRecords(s.messages),
      tokenUsage: s.lastTokenUsage
    }
    void window.lc.aiSaveSession(record)
  }

  
  const persistSessionById = (sessionId: string, inProgress?: PersistedSessionInProgress | null): void => {
    const s = get()
    const meta = s.sessions.find((m) => m.id === sessionId)
    if (!meta) return
    // 消息还在磁盘上的会话：先读回来再写，否则改名/归档这类元信息改动会丢，
    // 也会把空消息写进文件。
    if (unloadedMessages.has(sessionId)) {
      void ensureSessionHydrated(sessionId).then((ok) => {
        if (ok) persistSessionById(sessionId, inProgress)
      })
      return
    }
    const messages = sessionId === s.currentSessionId ? s.messages : s.sessionMessages[sessionId]
    if (!messages || messages.length === 0) return
    const tasks = sessionId === s.currentSessionId ? s.tasks : s.sessionTasks[sessionId] ?? []
    const tokenUsage =
      sessionId === s.currentSessionId ? s.lastTokenUsage : s.sessionTokenUsage[sessionId] ?? null
    const record: PersistedSession = {
      id: meta.id,
      title: meta.title,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      workspaceId: meta.cwd ?? null,
      profileId: meta.profileId ?? null,
      archived: meta.archived ?? false,
      reasoningEffort: meta.reasoningEffort ?? null,
      messages,
      history: reconstructHistory(messages),
      tasks,
      replacementRecords: extractContentReplacementRecords(messages),
      tokenUsage,
      inProgress: inProgress ?? null
    }
    void window.lc.aiSaveSession(record)
  }

  const flushPersistSession = (sessionId: string, inProgress?: PersistedSessionInProgress | null): void => {
    const timer = persistTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      persistTimers.delete(sessionId)
    }
    persistSessionById(sessionId, inProgress ?? null)
  }

  const schedulePersistSession = (sessionId: string, inProgress: PersistedSessionInProgress, delayMs = 1000): void => {
    const existing = persistTimers.get(sessionId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      persistTimers.delete(sessionId)
      persistSessionById(sessionId, inProgress)
    }, delayMs)
    persistTimers.set(sessionId, timer)
  }


  const dispatchTurn = async (
    text: string,
    options?: {
      attachments?: ContextAttachment[]
      images?: ImageAttachment[]
      resendOfTurnId?: string
      addUserBubble?: boolean
      
      turnId?: string
    }
  ): Promise<void> => {
    const turnId = options?.turnId ?? uuid()
    const addUserBubble = options?.addUserBubble !== false
    const sessionId = get().currentSessionId
    turnSessionMap.set(turnId, sessionId)
    turnStartedAt.set(turnId, Date.now())
    // 旧会话的消息是按需加载的：先补齐再追加本轮气泡，否则后续补齐时会把气泡冲掉。
    if (unloadedMessages.has(sessionId)) await ensureSessionHydrated(sessionId)
    set((s) => {
      
      const sessions = s.sessions.map((meta) => {
        if (meta.id !== sessionId) return meta
        const isFirst = addUserBubble && s.messages.every((m) => m.role !== 'user')
        return {
          ...meta,
          title: isFirst && meta.title === DEFAULT_SESSION_TITLE ? deriveTitle(text) : meta.title,
          updatedAt: Date.now()
        }
      })
      return {
        streaming: true,
        currentTurnId: turnId,
        lastUserText: text,
        sessions,
        messages: addUserBubble
          ? [...s.messages, { id: uuid(), role: 'user', content: text, turnId, images: options?.images }]
          : s.messages
      }
    })
    
    if (!hydratedMain.has(sessionId)) {
      await ensureSessionHydrated(sessionId)
    }
    const sessionMeta = get().sessions.find((m) => m.id === sessionId)
    const sessionCwd = sessionMeta?.cwd ?? null
    // 对话绑定的模型；不传则由主进程回退到全局默认模型。
    const sessionProfileId = sessionMeta?.profileId ?? null
    // 对话级推理强度覆盖；不传则用模型配置里的值。
    const sessionReasoningEffort = sessionMeta?.reasoningEffort ?? null
    const att =
      options?.attachments && options.attachments.length > 0
        ? options.attachments.filter(
            (a) =>
              (a.kind === 'file' || a.kind === 'folder' || a.kind === 'rule') &&
              a.path &&
              a.content
          )
        : undefined
    try {
      const ack = await window.lc.aiSend({
        sessionId,
        turnId,
        message: text,
        sessionCwd,
        permissionMode: get().permissionMode,
        leanMode: get().leanMode,
        ...(sessionProfileId ? { profileId: sessionProfileId } : {}),
        ...(sessionReasoningEffort ? { reasoningEffort: sessionReasoningEffort } : {}),
        ...(options?.resendOfTurnId ? { resendOfTurnId: options.resendOfTurnId } : {}),
        ...(att && att.length > 0 ? { attachments: att } : {}),
        ...(options?.images && options.images.length > 0 ? { images: options.images } : {})
      })
      if (!ack.ok) {
        // 起回合失败（非回合内错误）：冻结队列，避免剩余排队消息反复尝试发不出去。
        pauseQueue(sessionId)
        set((s) => ({
          streaming: false,
          currentTurnId: null,
          messages: [
            ...s.messages,
            { id: uuid(), role: 'error', content: ack.error ?? '发送失败', errorCode: 'unknown' }
          ]
        }))
      }
    } catch (e) {
      pauseQueue(sessionId)
      set((s) => ({
        streaming: false,
        currentTurnId: null,
        messages: [
          ...s.messages,
          {
            id: uuid(),
            role: 'error',
            content: e instanceof Error ? e.message : '发送失败',
            errorCode: 'unknown'
          }
        ]
      }))
    }
  }

  // —— 排队消息 ——
  // 只有当前会话能起新回合（dispatchTurn 以 currentSessionId 为准），因此后台会话的队列
  // 不会被自动清空，而是等用户切回该会话时再补发，避免消息串到别的会话上。
  const writeQueue = (sessionId: string, next: SessionQueue): void => {
    set((s) => {
      const sessionQueues = { ...s.sessionQueues }
      if (next.items.length === 0 && !next.paused) delete sessionQueues[sessionId]
      else sessionQueues[sessionId] = next
      return { sessionQueues }
    })
  }

  const dropQueue = (sessionId: string): void => {
    set((s) => {
      if (!s.sessionQueues[sessionId]) return {}
      const sessionQueues = { ...s.sessionQueues }
      delete sessionQueues[sessionId]
      return { sessionQueues }
    })
  }

  const pauseQueue = (sessionId: string): void => {
    const q = get().sessionQueues[sessionId]
    if (!q || q.items.length === 0 || q.paused) return
    writeQueue(sessionId, { ...q, paused: true })
  }

  const flushNextQueued = (sessionId: string): void => {
    const s = get()
    if (!sessionId || sessionId !== s.currentSessionId || s.streaming) return
    const q = s.sessionQueues[sessionId]
    if (!q || q.paused || q.items.length === 0) return
    const [next, ...rest] = q.items
    writeQueue(sessionId, { items: rest, paused: false })
    void dispatchTurn(next.text, {
      attachments: next.attachments,
      images: next.images,
      addUserBubble: true
    })
  }

  // —— 流式事件批处理 ——
  // Provider 每吐一小段文本就会产生一个 delta 事件，逐个 set() 会让 React 在
  // 流式期间按 token 频率全量重渲染。这里用 rAF 把一帧内到达的事件合并成单次
  // set()，把渲染频率从“每 token”降到“每帧”，是降低流式 CPU 的核心手段。
  const eventQueue: AgentEvent[] = []
  let flushScheduled = false

  const scheduleFlush = (): void => {
    if (flushScheduled) return
    flushScheduled = true
    const run = (): void => {
      flushScheduled = false
      flushEvents()
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
    else setTimeout(run, 16)
  }

  // 将单个事件折叠进“工作态”，返回该事件产生的状态补丁；副作用（inline diff、
  // 持久化）收集到 side 中，待整批 set 完成后统一执行，避免在 set 内做副作用。
  const foldEvent = (
    s: AgentState,
    event: AgentEvent,
    side: {
      persistFinal: Set<string>
      failed: Set<string>
      persistProgress: Map<string, PersistedSessionInProgress>
      inlineDiff: Array<() => void>
    }
  ): Partial<AgentState> => {
    const eventTurnId = 'turnId' in event ? ((event as { turnId?: string }).turnId ?? undefined) : undefined

    if (event.type === 'task_list_updated') {
      if (event.sessionId === s.currentSessionId) {
        return {
          tasks: event.tasks,
          sessionTasks: { ...s.sessionTasks, [event.sessionId]: event.tasks }
        }
      }
      return { sessionTasks: { ...s.sessionTasks, [event.sessionId]: event.tasks } }
    }

    if (event.type === 'turn_start' && !turnSessionMap.has(event.turnId)) {
      turnSessionMap.set(event.turnId, s.currentSessionId)
    }
    const owner = eventTurnId ? turnSessionMap.get(eventTurnId) : undefined
    const targetSession = owner ?? s.currentSessionId
    const isActive = targetSession === s.currentSessionId

    let sessionsPatch: Partial<AgentState> | null = null
    if (event.type === 'workspace_root_changed') {
      const ev = event
      sessionsPatch = {
        sessions: s.sessions.map((m) =>
          m.id === targetSession ? { ...m, cwd: ev.workspaceRoot ?? null } : m
        )
      }
    }

    const rt: SessionRuntime = isActive
      ? {
          messages: s.messages,
          streaming: s.streaming,
          turnId: s.currentTurnId,
          assistantId: s.currentAssistantId,
          canRevert: s.canRevert
        }
      : {
          messages: s.sessionMessages[targetSession] ?? [],
          streaming: s.sessionStreaming[targetSession]?.streaming ?? false,
          turnId: s.sessionStreaming[targetSession]?.turnId ?? null,
          assistantId: s.sessionStreaming[targetSession]?.assistantId ?? null,
          canRevert: s.sessionCanRevert[targetSession] ?? false
        }

    const next = reduceSessionEvent(rt, event)

    if (isActive) {
      if (event.type === 'file_change_proposed') {
        const ev = event
        side.inlineDiff.push(() => useInlineDiffStore.getState().proposeDiffFromRaw(ev.path, ev.diff))
      } else if (event.type === 'file_change_applied' || event.type === 'file_change_rejected') {
        const ev = event
        side.inlineDiff.push(() => useInlineDiffStore.getState().clearDiff(ev.path))
      }
    }

    const nextStreamingMap = { ...s.sessionStreaming }
    if (next.streaming) {
      nextStreamingMap[targetSession] = {
        streaming: true,
        turnId: next.turnId,
        assistantId: next.assistantId
      }
    } else {
      delete nextStreamingMap[targetSession]
    }

    const mapPatch: Partial<AgentState> = {
      sessionMessages: { ...s.sessionMessages, [targetSession]: next.messages },
      sessionCanRevert: { ...s.sessionCanRevert, [targetSession]: next.canRevert },
      sessionStreaming: nextStreamingMap,
      ...((event.type === 'turn_end' || event.type === 'context_estimate') && event.usage
        ? { sessionTokenUsage: { ...s.sessionTokenUsage, [targetSession]: event.usage } }
        : {})
    }

    let result: Partial<AgentState>
    if (isActive) {
      const attentionPatch = s.sessionAttention[targetSession]
        ? { sessionAttention: (() => { const a = { ...s.sessionAttention }; delete a[targetSession]; return a })() }
        : {}
      result = {
        ...(sessionsPatch ?? {}),
        messages: next.messages,
        streaming: next.streaming,
        currentTurnId: next.turnId,
        currentAssistantId: next.assistantId,
        canRevert: next.canRevert,
        ...(event.type === 'turn_end' ? { lastTokenUsage: event.usage ?? s.lastTokenUsage } : {}),
        ...(event.type === 'context_estimate' ? { lastTokenUsage: event.usage } : {}),
        ...mapPatch,
        ...attentionPatch
      }
    } else {
      const needsAttention = hasPendingAttention(next.messages)
      const wasAttention = !!s.sessionAttention[targetSession]
      const attentionPatch =
        needsAttention !== wasAttention
          ? { sessionAttention: { ...s.sessionAttention, [targetSession]: needsAttention } }
          : {}
      result = { ...(sessionsPatch ?? {}), ...mapPatch, ...attentionPatch }
    }

    if (event.type === 'turn_end' || event.type === 'error') {
      if (eventTurnId) {
        turnSessionMap.delete(eventTurnId)
        turnStartedAt.delete(eventTurnId)
      }
      if (event.type === 'error') side.failed.add(targetSession)
      side.persistFinal.add(targetSession)
    } else if (eventTurnId) {
      const reason = inProgressReasonFromEvent(event)
      if (reason) {
        const now = Date.now()
        side.persistProgress.set(targetSession, {
          turnId: eventTurnId,
          startedAt: turnStartedAt.get(eventTurnId) ?? now,
          lastEventAt: now,
          reason
        })
      }
    }

    return result
  }

  function flushEvents(): void {
    if (eventQueue.length === 0) return
    const events = eventQueue.splice(0, eventQueue.length)
    const side = {
      persistFinal: new Set<string>(),
      failed: new Set<string>(),
      persistProgress: new Map<string, PersistedSessionInProgress>(),
      inlineDiff: [] as Array<() => void>
    }
    set((s) => {
      let working = s
      let patch: Partial<AgentState> = {}
      for (const event of events) {
        const p = foldEvent(working, event, side)
        working = { ...working, ...p }
        patch = { ...patch, ...p }
      }
      return patch
    })
    for (const op of side.inlineDiff) op()
    for (const [id, progress] of side.persistProgress) {
      if (!side.persistFinal.has(id)) schedulePersistSession(id, progress)
    }
    for (const id of side.persistFinal) flushPersistSession(id, null)
    // 回合结束后补发队列：出错则冻结（避免在失败状态下连环发出后续消息），
    // 正常结束则发出下一条排队消息。
    for (const id of side.persistFinal) {
      if (side.failed.has(id)) pauseQueue(id)
      else flushNextQueued(id)
    }
  }

  const initialSessionId = 'default'

  return {
    messages: [],
    sessions: [
      {
        id: initialSessionId,
        title: DEFAULT_SESSION_TITLE,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        cwd: null
      }
    ],
    currentSessionId: initialSessionId,
    currentWorkspaceId: null,
    openTabs: [initialSessionId],
    sessionMessages: {},
    sessionMessagesLoading: {},
    sessionCanRevert: {},
    tasks: [],
    sessionTasks: {},
    permissionMode: initialPreferences.permissionMode,
    leanMode: initialPreferences.leanMode,
    newSessionReasoningEffort: initialPreferences.newSessionReasoningEffort,
    streaming: false,
    currentTurnId: null,
    currentAssistantId: null,
    sessionStreaming: {},
    sessionAttention: {},
    canRevert: false,
    activeProfile: null,
    lastTokenUsage: null,
    sessionTokenUsage: {},
    sessionQueues: {},
    lastUserText: null,
    initialized: false,

    init: () => {
      if (get().initialized) return
      set({ initialized: true })
      window.lc.onAiEvent((event) => get().applyEvent(event))
      // 后台（含微信 Agent 工具）切换激活模型时，刷新输入框模型下拉等 UI。
      window.lc.onProfilesChanged?.(() => void get().refreshActiveProfile())
      syncEditorDirtyPaths()
      void get().refreshActiveProfile()
      // 启动时把当前自动审批开关同步到主进程，保证微信通道读到的是最新值。
      void window.lc.aiSetPermissionMode?.(get().permissionMode)
      // 精简模式与越狱模式二选一：启动时若精简模式开着，顺手关掉残留的越狱设置。
      if (get().leanMode) void window.lc.aiSaveAgentSettings?.({ jailbreakMode: false }).catch(() => {})
      const ws = useWorkspaceStore.getState().workspace?.path ?? null
      set({ currentWorkspaceId: ws })
      void get().loadAllSessions()
    },

    loadSessions: async () => {
      await get().loadAllSessions()
    },

    setWorkspace: async (workspaceId) => {
      set({ currentWorkspaceId: workspaceId ?? null })

      
      
      if (!workspaceId) return
      const s = get()
      if (s.streaming) return
      const belongs = (cwd: string | null): boolean => !!cwd && pathsEqual(cwd, workspaceId)

      const current = s.sessions.find((m) => m.id === s.currentSessionId)
      if (current && belongs(current.cwd)) return

      
      const targetId = s.openTabs.find((id) => {
        const meta = s.sessions.find((m) => m.id === id)
        return meta && belongs(meta.cwd)
      })
      if (targetId) {
        get().switchSession(targetId)
        return
      }

      
      const stashed = stashCurrentSessionState(s)
      set({
        ...stashed,
        currentSessionId: '',
        messages: [],
        tasks: [],
        streaming: false,
        currentTurnId: null,
        currentAssistantId: null,
        canRevert: false,
        lastTokenUsage: null,
        lastUserText: null
      })
    },

    loadAllSessions: async () => {

      if (get().streaming) return

      turnSessionMap.clear()
      persistCurrent()
      unloadedMessages.clear()


      const startEmptySession = (): void => {
        const id = uuid()
        hydratedMain.add(id)
        set({
          sessions: [
            {
              id,
              title: DEFAULT_SESSION_TITLE,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              cwd: get().currentWorkspaceId,
              profileId: get().activeProfile?.id ?? null,
              reasoningEffort: get().newSessionReasoningEffort ?? null
            }
          ],
          openTabs: [id],
          currentSessionId: id,
          sessionMessages: {},
          sessionMessagesLoading: {},
          sessionCanRevert: {},
          sessionTasks: {},
          sessionStreaming: {},
          sessionAttention: {},
          sessionTokenUsage: {},
          messages: [],
          tasks: [],
          canRevert: false,
          streaming: false,
          currentTurnId: null,
          currentAssistantId: null,
          lastTokenUsage: null,
          lastUserText: null
        })
      }

      let persisted: PersistedSession[] = []
      try {

        persisted = await window.lc.aiListSessions()
      } catch {
        persisted = []
      }

      if (!persisted.length) {

        startEmptySession()
        return
      }

      const sessions: SessionMeta[] = persisted.map((p) => ({
        id: p.id,
        title: p.title,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        cwd: p.workspaceId ?? null,
        profileId: p.profileId ?? null,
        reasoningEffort: p.reasoningEffort ?? null,
        archived: p.archived ?? false
      }))
      const sessionMessages: Record<string, ChatMessageView[]> = {}
      const sessionTasks: Record<string, AgentTask[]> = {}
      const sessionTokenUsage: Record<string, TokenUsage | null> = {}
      for (const p of persisted) {
        if (p.metaOnly) {
          // 消息体还在磁盘上，等用户真正打开这个会话时再读。
          unloadedMessages.add(p.id)
          continue
        }
        sessionMessages[p.id] = recoverPersistedMessages((p.messages as ChatMessageView[]) ?? [], p.inProgress)
        sessionTasks[p.id] = p.tasks ?? []
        sessionTokenUsage[p.id] = p.tokenUsage ?? null
      }
      const top = sessions[0]
      
      for (const id of [...hydratedMain]) {
        if (id !== 'default') hydratedMain.delete(id)
      }
      set({
        sessions,
        sessionMessages,
        sessionCanRevert: {},
        sessionTasks,
        sessionStreaming: {},
        sessionAttention: {},
        sessionTokenUsage,
        openTabs: [top.id],
        currentSessionId: top.id,
        messages: sessionMessages[top.id] ?? [],
        tasks: sessionTasks[top.id] ?? [],
        canRevert: false,
        streaming: false,
        currentTurnId: null,
        currentAssistantId: null,
        lastTokenUsage: sessionTokenUsage[top.id] ?? null,
        lastUserText: null
      })
    },

    hasSessionMessages: (id) => {
      if (unloadedMessages.has(id)) return true
      const s = get()
      const msgs = id === s.currentSessionId ? s.messages : s.sessionMessages[id]
      return !!msgs && msgs.length > 0
    },

    getSessionMessages: async (id) => {
      if (unloadedMessages.has(id)) await ensureSessionHydrated(id)
      const s = get()
      return id === s.currentSessionId ? s.messages : (s.sessionMessages[id] ?? [])
    },

    newSession: (cwd) => {
      const id = uuid()
      hydratedMain.add(id)
      set((s) => {
        const stashed = stashCurrentSessionState(s)
        return {
          ...stashed,
          sessions: [
            ...s.sessions,
            {
              id,
              title: DEFAULT_SESSION_TITLE,
              createdAt: Date.now(),
              updatedAt: Date.now(),

              cwd: cwd === undefined ? s.currentWorkspaceId : cwd,
              // 新对话继承当前全局默认模型，之后可在对话内单独切换而不影响其他对话
              profileId: s.activeProfile?.id ?? null,
              // 首页下拉选定的推理强度预设；未选则跟随模型配置
              reasoningEffort: s.newSessionReasoningEffort ?? null
            }
          ],
          openTabs: [...s.openTabs.filter((t) => t !== id), id],
          currentSessionId: id,
          messages: [],
          tasks: [],
          streaming: false,
          currentTurnId: null,
          currentAssistantId: null,
          canRevert: false,
          lastTokenUsage: null,
          lastUserText: null
        }
      })
    },

    switchSession: (id) => {
      const s = get()
      if (id === s.currentSessionId) return
      if (!s.sessions.some((m) => m.id === id)) return
      const stashed = stashCurrentSessionState(s)
      const openTabs = s.openTabs.includes(id) ? s.openTabs : [...s.openTabs, id]
      const targetMessages = stashed.sessionMessages[id] ?? []
      const targetStreaming = stashed.sessionStreaming[id]
      const sessionAttention = { ...s.sessionAttention }
      delete sessionAttention[id]
      set({
        ...stashed,
        openTabs,
        currentSessionId: id,
        messages: targetMessages,
        tasks: stashed.sessionTasks[id] ?? [],
        canRevert: stashed.sessionCanRevert[id] ?? false,
        streaming: targetStreaming?.streaming ?? false,
        currentTurnId: targetStreaming?.turnId ?? null,
        currentAssistantId: targetStreaming?.assistantId ?? null,
        sessionAttention,
        lastTokenUsage: stashed.sessionTokenUsage[id] ?? null,
        lastUserText: null
      })
      // 切回一个已结束（或从未开始）的会话时，补发它自己积压的排队消息。
      flushNextQueued(id)
      // 启动时没预加载消息的旧会话，切过去时再读盘补齐。
      if (unloadedMessages.has(id)) void ensureSessionHydrated(id)
    },

    deleteSession: (id) => {
      const s = get()
      const isTargetStreaming = id === s.currentSessionId ? s.streaming : !!s.sessionStreaming[id]?.streaming
      if (isTargetStreaming) return
      if (!s.sessions.some((m) => m.id === id)) return
      dropQueue(id)

      const stashed = stashCurrentSessionState(s)
      const remainingSessions = s.sessions.filter((m) => m.id !== id)
      const remainingTabs = s.openTabs.filter((tabId) => tabId !== id)
      void window.lc.aiDeleteSession(id)
      unloadedMessages.delete(id)

      const nextSessionMessages = { ...stashed.sessionMessages }
      delete nextSessionMessages[id]
      const nextCanRevert = { ...stashed.sessionCanRevert }
      delete nextCanRevert[id]
      const nextSessionTasks = { ...stashed.sessionTasks }
      delete nextSessionTasks[id]
      const nextSessionStreaming = { ...stashed.sessionStreaming }
      delete nextSessionStreaming[id]
      const nextSessionTokenUsage = { ...stashed.sessionTokenUsage }
      delete nextSessionTokenUsage[id]
      const nextAttention = { ...s.sessionAttention }
      delete nextAttention[id]

      if (id !== s.currentSessionId) {
        set({
          sessions: remainingSessions,
          openTabs: remainingTabs,
          sessionMessages: nextSessionMessages,
          sessionCanRevert: nextCanRevert,
          sessionTasks: nextSessionTasks,
          sessionStreaming: nextSessionStreaming,
          sessionTokenUsage: nextSessionTokenUsage,
          sessionAttention: nextAttention
        })
        return
      }

      if (remainingTabs.length === 0) {
        set({
          sessions: remainingSessions,
          openTabs: [],
          currentSessionId: '',
          sessionMessages: nextSessionMessages,
          sessionCanRevert: nextCanRevert,
          sessionTasks: nextSessionTasks,
          sessionStreaming: nextSessionStreaming,
          sessionTokenUsage: nextSessionTokenUsage,
          sessionAttention: nextAttention,
          messages: [],
          tasks: [],
          canRevert: false,
          streaming: false,
          currentTurnId: null,
          currentAssistantId: null,
          lastTokenUsage: null,
          lastUserText: null
        })
        return
      }

      const deletedTabIndex = s.openTabs.indexOf(id)
      const nextId = remainingTabs[Math.min(Math.max(deletedTabIndex, 0), remainingTabs.length - 1)]
      const nextStreamingInfo = nextSessionStreaming[nextId]
      const attentionAfter = { ...nextAttention }
      delete attentionAfter[nextId]
      set({
        sessions: remainingSessions,
        openTabs: remainingTabs,
        currentSessionId: nextId,
        messages: nextSessionMessages[nextId] ?? [],
        tasks: nextSessionTasks[nextId] ?? [],
        canRevert: nextCanRevert[nextId] ?? false,
        sessionMessages: nextSessionMessages,
        sessionCanRevert: nextCanRevert,
        sessionTasks: nextSessionTasks,
        sessionStreaming: nextSessionStreaming,
        sessionTokenUsage: nextSessionTokenUsage,
        sessionAttention: attentionAfter,
        streaming: nextStreamingInfo?.streaming ?? false,
        currentTurnId: nextStreamingInfo?.turnId ?? null,
        currentAssistantId: nextStreamingInfo?.assistantId ?? null,
        lastTokenUsage: nextSessionTokenUsage[nextId] ?? null,
        lastUserText: null
      })
      if (unloadedMessages.has(nextId)) void ensureSessionHydrated(nextId)
    },

    openSessionTab: (id) => {
      const s = get()
      if (!s.sessions.some((m) => m.id === id)) return
      if (s.openTabs.includes(id)) return
      set({ openTabs: [...s.openTabs, id] })
    },

    archiveSession: (id, archived) => {
      const s = get()
      if (!s.sessions.some((m) => m.id === id)) return
      set({
        sessions: s.sessions.map((m) => (m.id === id ? { ...m, archived } : m))
      })
      persistSessionById(id)
    },

    renameSession: (id, title) => {
      const trimmed = title.trim()
      if (!trimmed) return
      const s = get()
      if (!s.sessions.some((m) => m.id === id)) return
      set({
        sessions: s.sessions.map((m) => (m.id === id ? { ...m, title: trimmed } : m))
      })
      // 与 archiveSession 同理：空会话不落盘，重命名结果随首轮发送一起写入
      persistSessionById(id)
    },

    setSessionProfile: (id, profileId) => {
      const s = get()
      if (!s.sessions.some((m) => m.id === id)) return
      set({
        sessions: s.sessions.map((m) => (m.id === id ? { ...m, profileId } : m))
      })
      // 空会话按设计不落盘（persistSessionById 跳过无消息会话，避免产生空文件），
      // 此时选择仅存于内存，首轮发送时随会话一起写入；这与空会话本身不持久化一致。
      persistSessionById(id)
    },

    setSessionReasoningEffort: (id, effort) => {
      const s = get()
      if (!s.sessions.some((m) => m.id === id)) return
      set({
        sessions: s.sessions.map((m) => (m.id === id ? { ...m, reasoningEffort: effort } : m))
      })
      persistSessionById(id)
    },

    closeSessionTab: (id) => {
      const s = get()
      const isTabStreaming = id === s.currentSessionId ? s.streaming : !!s.sessionStreaming[id]?.streaming
      if (isTabStreaming) return
      if (!s.openTabs.includes(id)) return

      const stashed = stashCurrentSessionState(s)
      const remaining = s.openTabs.filter((t) => t !== id)
      if (remaining.length === 0) {
        set({
          ...stashed,
          openTabs: [],
          currentSessionId: '',
          messages: [],
          tasks: [],
          canRevert: false,
          streaming: false,
          currentTurnId: null,
          currentAssistantId: null,
          lastTokenUsage: null,
          lastUserText: null
        })
        return
      }
      if (id === s.currentSessionId) {
        const idx = s.openTabs.indexOf(id)
        const nextId = remaining[Math.min(idx, remaining.length - 1)]
        const nextStreamingInfo = stashed.sessionStreaming[nextId]
        const sessionAttention = { ...s.sessionAttention }
        delete sessionAttention[nextId]
        set({
          ...stashed,
          openTabs: remaining,
          currentSessionId: nextId,
          messages: stashed.sessionMessages[nextId] ?? [],
          tasks: stashed.sessionTasks[nextId] ?? [],
          canRevert: stashed.sessionCanRevert[nextId] ?? false,
          sessionAttention,
          streaming: nextStreamingInfo?.streaming ?? false,
          currentTurnId: nextStreamingInfo?.turnId ?? null,
          currentAssistantId: nextStreamingInfo?.assistantId ?? null,
          lastTokenUsage: stashed.sessionTokenUsage[nextId] ?? null,
          lastUserText: null
        })
        if (unloadedMessages.has(nextId)) void ensureSessionHydrated(nextId)
      } else {
        set({ openTabs: remaining })
      }
    },

    setLeanMode: (v) => {
      set({ leanMode: v })
      saveAgentPreferences({ leanMode: v })
      // 精简模式与越狱模式二选一：开启精简模式时自动关闭越狱模式。
      if (v) void window.lc.aiSaveAgentSettings?.({ jailbreakMode: false }).catch(() => {})
    },

    setNewSessionReasoningEffort: (v) => {
      set({ newSessionReasoningEffort: v })
      saveAgentPreferences({ newSessionReasoningEffort: v })
    },

    revert: async () => {
      if (!get().canRevert) return
      set({ canRevert: false })
      try {
        const { reverted } = await window.lc.aiRevertCheckpoint(get().currentSessionId)
        if (reverted > 0) {
          set((s) => ({
            messages: [
              ...s.messages,
              {
                id: uuid(),
                role: 'assistant',
                content: `已撤销 AI 对 ${reverted} 个文件的修改。`
              }
            ]
          }))
        }
      } catch {
        set({ canRevert: true })
      }
    },

    refreshActiveProfile: async () => {
      try {
        const profile = await window.lc.aiGetActiveProfile()
        set({ activeProfile: profile })
      } catch {
        set({ activeProfile: null })
      }
    },

    sendMessage: async (text, attachments, images) => {
      const trimmed = text.trim()
      if (!trimmed && !(images && images.length > 0)) return
      const sessionId = get().currentSessionId
      if (!sessionId) return
      // 执行中（或队列已被冻结）时改为入队，由回合结束后自动补发，输入不再被吞掉。
      const queued = get().sessionQueues[sessionId]
      if (get().streaming || (queued && queued.items.length > 0)) {
        get().enqueueMessage(trimmed, attachments, images)
        return
      }
      await dispatchTurn(trimmed, { attachments, images, addUserBubble: true })
    },

    enqueueMessage: (text, attachments, images) => {
      const trimmed = text.trim()
      if (!trimmed && !(images && images.length > 0)) return
      const sessionId = get().currentSessionId
      if (!sessionId) return
      const q = get().sessionQueues[sessionId] ?? { items: [], paused: false }
      const items = [
        ...q.items,
        {
          id: uuid(),
          text: trimmed,
          attachments: attachments && attachments.length > 0 ? [...attachments] : undefined,
          images: images && images.length > 0 ? [...images] : undefined,
          createdAt: Date.now()
        }
      ]
      // 用户显式发新消息即视为恢复投递，队列里的旧消息按先来先发顺序继续。
      writeQueue(sessionId, { items, paused: false })
      flushNextQueued(sessionId)
    },

    removeQueuedMessage: (id) => {
      const sessionId = get().currentSessionId
      const q = get().sessionQueues[sessionId]
      if (!q) return
      writeQueue(sessionId, { ...q, items: q.items.filter((item) => item.id !== id) })
    },

    clearQueue: () => {
      const sessionId = get().currentSessionId
      if (!get().sessionQueues[sessionId]) return
      writeQueue(sessionId, { items: [], paused: false })
    },

    resumeQueue: () => {
      const sessionId = get().currentSessionId
      const q = get().sessionQueues[sessionId]
      if (!q) return
      writeQueue(sessionId, { ...q, paused: false })
      flushNextQueued(sessionId)
    },

    regenerate: async (assistantMessageId) => {
      if (get().streaming) return
      const s = get()
      const idx = s.messages.findIndex((m) => m.id === assistantMessageId)
      if (idx < 0) return
      const target = s.messages[idx]
      if (target.role !== 'assistant' || !target.turnId) return
      const turnId = target.turnId
      const userMsg = [...s.messages]
        .slice(0, idx)
        .reverse()
        .find((m) => m.role === 'user' && m.turnId === turnId)
      if (!userMsg?.content.trim()) return
      set({ messages: s.messages.slice(0, idx) })
      
      await dispatchTurn(userMsg.content.trim(), {
        resendOfTurnId: turnId,
        addUserBubble: false,
        turnId
      })
    },

    editAndResend: async (userMessageId, newText) => {
      const trimmed = newText.trim()
      if (!trimmed || get().streaming) return
      const s = get()
      const idx = s.messages.findIndex((m) => m.id === userMessageId)
      if (idx < 0) return
      const target = s.messages[idx]
      if (target.role !== 'user' || !target.turnId) return
      set({
        messages: [...s.messages.slice(0, idx), { ...target, content: trimmed }]
      })
      
      await dispatchTurn(trimmed, {
        resendOfTurnId: target.turnId,
        addUserBubble: false,
        turnId: target.turnId
      })
    },

    stop: () => {
      if (!get().streaming) return
      // 主动喊停时冻结队列：否则本轮结束后队列会立刻接着跑，看起来像「没停下来」。
      pauseQueue(get().currentSessionId)
      set((s) => ({
        messages: s.messages
          .filter((m) => !(m.role === 'filechange' && m.fileStatus === 'streaming'))
          .map((m) => {
            if (m.role === 'permission' && m.permissionStatus === 'pending') {
              return { ...m, permissionStatus: 'deny' as const }
            }
            if (m.role === 'question' && m.questionStatus === 'pending') {
              return { ...m, questionStatus: 'cancelled' as const }
            }
            if (m.role === 'filechange' && m.fileStatus === 'proposed') {
              return { ...m, fileStatus: 'rejected' as const }
            }
            return m
          })
      }))
      void window.lc.aiStop(get().currentSessionId)
    },

    retry: () => {
      const text = get().lastUserText
      if (!text || get().streaming) return
      
      set((s) => {
        const msgs = [...s.messages]
        while (msgs.length > 0 && msgs[msgs.length - 1].role === 'error') msgs.pop()
        return { messages: msgs }
      })
      void dispatchTurn(text, { addUserBubble: false })
    },

    clear: () => {
      dropQueue(get().currentSessionId)
      set((s) => ({
        messages: [],
        tasks: [],
        lastUserText: null,
        lastTokenUsage: null,
        sessionTokenUsage: { ...s.sessionTokenUsage, [s.currentSessionId]: null }
      }))
      void window.lc.aiClearHistory(get().currentSessionId)
    },

    compactContext: async () => {
      const s = get()
      if (s.streaming) {
        toast.warn('正在生成回复，请等待完成后再压缩上下文')
        return
      }
      const sessionId = s.currentSessionId
      if (!sessionId) return
      const meta = s.sessions.find((m) => m.id === sessionId)
      const cwd = meta?.cwd ?? null
      // 压缩发生在对话内，必须与对话正文用同一个模型，否则摘要风格与本轮回复脱节。
      const compactProfileId = meta?.profileId ?? s.activeProfile?.id ?? null
      const pushNotice = (content: string): void => {
        set((st) => ({
          messages: [...st.messages, { id: uuid(), role: 'notice' as const, content }]
        }))
      }
      try {
        const res = await window.lc.aiCompactNow({
          sessionId,
          profileId: compactProfileId,
          workspaceRoot: cwd
        })
        if (res.compacted) {
          pushNotice(
            res.preTokens
              ? `已手动压缩早期对话以释放上下文空间（压缩前约 ${res.preTokens.toLocaleString()} tokens）。`
              : '已手动压缩早期对话以释放上下文空间。'
          )
        } else if (res.reason === 'too_short' || res.reason === 'nothing_to_compact') {
          toast.info('当前对话较短，暂无需要压缩的早期上下文')
        } else if (res.reason === 'busy') {
          toast.warn('正在生成回复，请等待完成后再压缩上下文')
        } else if (res.reason === 'no_profile') {
          toast.warn('尚未配置模型，无法压缩上下文')
        } else {
          toast.warn('上下文压缩未成功，请稍后重试')
        }
      } catch {
        toast.warn('上下文压缩失败，请稍后重试')
      }
    },

    respondPermission: (requestId, decision) => {
      set((s) => ({
        messages: s.messages.map((m) =>
          m.id === requestId
            ? { ...m, permissionStatus: decision === 'deny' ? 'deny' : 'allow' }
            : m
        )
      }))
      void window.lc.aiPermissionResponse(get().currentSessionId, requestId, decision)
    },

    respondUserQuestion: (requestId, response) => {
      set((s) => ({
        messages: s.messages.map((m) =>
          m.id === requestId
            ? {
                ...m,
                questionStatus: response.cancelled ? ('cancelled' as const) : ('answered' as const),
                questionAnswer: response.answer
              }
            : m
        )
      }))
      void window.lc.aiUserQuestionResponse(get().currentSessionId, requestId, response)
    },

    respondFileChange: (changeId, decision) => {
      syncEditorDirtyPaths()
      set((s) => ({
        messages: s.messages.map((m) =>
          m.id === changeId && m.fileStatus === 'proposed'
            ? {
                ...m,
                fileStatus: decision === 'accept' ? ('applied' as const) : ('rejected' as const)
              }
            : m
        )
      }))
      void window.lc.aiFileChangeResponse(get().currentSessionId, changeId, decision)
    },

    revertFileChange: async (changeId) => {
      if (fileChangeInFlight.has(changeId)) return
      const target = get().messages.find((m) => m.id === changeId && m.fileStatus === 'applied')
      if (!target) return
      syncEditorDirtyPaths()
      const setStatus = (status: 'applied' | 'reverted'): void => {
        set((s) => ({
          messages: s.messages.map((m) => (m.id === changeId ? { ...m, fileStatus: status } : m))
        }))
      }
      fileChangeInFlight.add(changeId)
      setStatus('reverted')
      try {
        await ensureSessionHydrated(get().currentSessionId)
        const { ok, reason } = await window.lc.aiRevertFileChange(get().currentSessionId, changeId)
        if (!ok) {
          setStatus('applied')
          toast.warn(revertFailMessage(reason))
        } else {
          persistCurrent()
        }
      } catch {
        setStatus('applied')
        toast.error('撤销失败，请重试')
      } finally {
        fileChangeInFlight.delete(changeId)
      }
    },

    redoFileChange: async (changeId) => {
      if (fileChangeInFlight.has(changeId)) return
      const target = get().messages.find((m) => m.id === changeId && m.fileStatus === 'reverted')
      if (!target) return
      syncEditorDirtyPaths()
      const setStatus = (status: 'applied' | 'reverted'): void => {
        set((s) => ({
          messages: s.messages.map((m) => (m.id === changeId ? { ...m, fileStatus: status } : m))
        }))
      }
      fileChangeInFlight.add(changeId)
      setStatus('applied')
      try {
        await ensureSessionHydrated(get().currentSessionId)
        const { ok, reason } = await window.lc.aiRedoFileChange(get().currentSessionId, changeId)
        if (!ok) {
          setStatus('reverted')
          toast.warn(revertFailMessage(reason))
        } else {
          persistCurrent()
        }
      } catch {
        setStatus('reverted')
        toast.error('操作失败，请重试')
      } finally {
        fileChangeInFlight.delete(changeId)
      }
    },

    handBackSubagent: (subagentId) => {
      const s = get()
      if (s.streaming) return
      const msg = s.messages.find((m) => m.role === 'subagent' && m.subagent?.id === subagentId)
      const sub = msg?.subagent
      if (!sub || sub.handedBack) return
      
      set((cur) => ({
        messages: cur.messages.map((m) =>
          m.role === 'subagent' && m.subagent?.id === subagentId
            ? { ...m, subagent: { ...m.subagent, handedBack: true } }
            : m
        )
      }))
      const prompt = [
        `后台子 Agent「${sub.title}」已完成。请基于它的执行结果继续：`,
        `（使用 run_subagent 的 resumeSubagentId="${subagentId}" 可获取完整记录）`
      ].join('\n')
      void get().sendMessage(prompt)
    },

    applyEvent: (event) => {
      // 入队 + rAF 批处理：一帧内到达的多个事件合并为一次 set()，把流式期间的
      // 渲染频率从“每 token”降到“每帧”。turn_end/error 这类终结事件也走同一队列，
      // 顺序得到保留，最多延迟一帧，不影响正确性。
      eventQueue.push(event)
      scheduleFlush()
    }
  }
})
