import { useEffect, useRef, useState } from 'react'
import type { ContextAttachment, ImageAttachment, ProviderProfileSummary, ReasoningEffort } from '@shared/agentTypes'
import {
  REASONING_EFFORT_LABELS,
  REASONING_EFFORT_LEVELS,
  clampReasoningEffortForModel,
  supportsReasoningEffort
} from '@shared/reasoningEffort'
import { useAgentStore } from '@/stores/agentStore'
import type { SessionQueue } from '@/stores/agentStore'
import { toWorkspaceRelative } from '@/utils/path'
import ContextPicker from './ContextPicker'
import MessageQueueBar from './MessageQueueBar'
import SlashPicker from './SlashPicker'
import type { SlashReference } from './slashCommand'
import ContextUsageRing from '@/components/StatusBar/ContextUsageRing'
import ContextUsagePopover from '@/components/StatusBar/ContextUsagePopover'

export interface AgentComposerProps {
  /** 当前对话的工作目录（@ 文件选择与附件相对路径都以它为准），可为空 */
  workspaceRoot?: string
  input: string
  cursor: number
  attachments: ContextAttachment[]
  images: ImageAttachment[]
  supportsVision: boolean
  pickingPath: string | null
  showPicker: boolean
  pickerActive: number
  pickSignal: number
  atMentionQuery: string
  slashRefs: SlashReference[]
  showSlashPicker: boolean
  slashQuery: string
  slashActive: number
  slashPickSignal: number
  hasProfile: boolean
  streaming: boolean
  /** 当前会话的待发送队列（执行期间用户后续发送的消息） */
  queue?: SessionQueue
  onRemoveQueued: (id: string) => void
  onClearQueue: () => void
  onResumeQueue: () => void
  onInputChange: (value: string) => void
  onSyncCursor: () => void
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void
  onDropFiles: (e: React.DragEvent<HTMLTextAreaElement>) => void
  onSend: () => void
  onStop: () => void
  onPick: (item: import('./ContextPicker').PickItem) => void
  onPickerActiveChange: (index: number) => void
  onPickerRowCount: (count: number) => void
  onSlashPick: (item: import('./SlashPicker').SlashItem) => void
  onSlashActiveChange: (index: number) => void
  onSlashRowCount: (count: number) => void
  onRemoveSlashRef: (id: string) => void
  onRemoveAttachment: (path: string) => void
  onRemoveImage: (dataUrl: string) => void
  textareaRef: React.RefObject<HTMLTextAreaElement>
}


export default function AgentComposer(props: AgentComposerProps): JSX.Element {

  const {
    workspaceRoot,
    input,
    attachments,
    images,
    supportsVision,
    pickingPath,
    showPicker,
    pickerActive,
    pickSignal,
    atMentionQuery,
    slashRefs,
    showSlashPicker,
    slashQuery,
    slashActive,
    slashPickSignal,
    hasProfile,
    streaming,
    queue,
    onRemoveQueued,
    onClearQueue,
    onResumeQueue,
    onInputChange,
    onSyncCursor,
    onKeyDown,
    onPaste,
    onDropFiles,
    onSend,
    onStop,
    onPick,
    onPickerActiveChange,
    onPickerRowCount,
    onSlashPick,
    onSlashActiveChange,
    onSlashRowCount,
    onRemoveSlashRef,
    onRemoveAttachment,
    onRemoveImage,
    textareaRef
  } = props

  const activeProfile = useAgentStore((s) => s.activeProfile)
  const leanMode = useAgentStore((s) => s.leanMode)
  const setLeanMode = useAgentStore((s) => s.setLeanMode)
  const currentSessionId = useAgentStore((s) => s.currentSessionId)
  const sessionProfileId = useAgentStore(
    (s) => s.sessions.find((m) => m.id === s.currentSessionId)?.profileId ?? null
  )
  const setSessionProfile = useAgentStore((s) => s.setSessionProfile)
  const sessionReasoningEffort = useAgentStore(
    (s) => s.sessions.find((m) => m.id === s.currentSessionId)?.reasoningEffort ?? null
  )
  const setSessionReasoningEffort = useAgentStore((s) => s.setSessionReasoningEffort)
  const [profiles, setProfiles] = useState<ProviderProfileSummary[]>([])
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const modelMenuRef = useRef<HTMLDivElement>(null)
  const [reasoningMenuOpen, setReasoningMenuOpen] = useState(false)
  const reasoningMenuRef = useRef<HTMLDivElement>(null)
  const lastTokenUsage = useAgentStore((s) => s.lastTokenUsage)
  const breakdown = lastTokenUsage?.contextBreakdown
  const [contextOpen, setContextOpen] = useState(false)
  const ringRef = useRef<HTMLDivElement>(null)

  // 会话级切换不再改动全局激活态，因此主要靠 profilesChanged 事件刷新列表。
  // 同时保留 activeProfile?.id 依赖作兜底：onProfilesChanged 缺失时仍能跟随
  // store 的全局刷新重新拉取，不会永久停在过期列表上。
  useEffect(() => {
    let cancelled = false
    const load = (): void => {
      void window.lc.aiListProfiles().then((list) => {
        if (!cancelled) setProfiles(list)
      })
    }
    load()
    const off = window.lc.onProfilesChanged?.(load)
    return () => {
      cancelled = true
      off?.()
    }
  }, [activeProfile?.id])

  useEffect(() => {
    if (!modelMenuOpen && !reasoningMenuOpen) return
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node
      if (!modelMenuRef.current?.contains(target)) setModelMenuOpen(false)
      if (!reasoningMenuRef.current?.contains(target)) setReasoningMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        // 阻断后续 Esc 监听（如 HomeScreen 的“退出对话”），关菜单不应连带退出
        e.preventDefault()
        setModelMenuOpen(false)
        setReasoningMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', onDown, true)
    // capture：保证先于 HomeScreen 的 window 级 Esc 监听执行
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [modelMenuOpen, reasoningMenuOpen])

  // 当前对话生效的模型：会话绑定优先，未绑定（或绑定的 profile 已被删除）则跟随全局默认模型，
  // 与主进程 submitTurn 的回退顺序保持一致。
  const boundProfile = sessionProfileId ? profiles.find((p) => p.id === sessionProfileId) : undefined
  const effectiveProfile = boundProfile ?? activeProfile

  // 只改当前对话的绑定，不动全局默认模型，因此其他对话不受影响。
  const switchProfile = (id: string): void => {
    setModelMenuOpen(false)
    if (!id || id === effectiveProfile?.id || !currentSessionId) return
    setSessionProfile(currentSessionId, id)
  }

  // 菜单展示全部已配置模型（含当前），当前项高亮并打勾；只有一个模型时无需展开。
  const canOpenMenu = profiles.length > 1
  const modelSwitcherDisabled = streaming || profiles.length === 0 || !canOpenMenu

  // 推理强度：仅当前对话生效，缺省跟随所用模型配置里的值。
  const reasoningSupported = !!effectiveProfile && supportsReasoningEffort(effectiveProfile.kind, effectiveProfile.model)
  const profileReasoningEffort = effectiveProfile?.reasoningEffort ?? null
  const reasoningEffortValue = sessionReasoningEffort ?? ''
  const reasoningDisabled = streaming || !reasoningSupported || !currentSessionId
  const reasoningTriggerLabel = sessionReasoningEffort
    ? `推理强度：${sessionReasoningEffort}`
    : profileReasoningEffort
      ? `推理强度：跟随模型（${profileReasoningEffort}）`
      : '推理强度：跟随模型'
  const reasoningOptions: { value: '' | ReasoningEffort; label: string; title: string }[] = [
    {
      value: '',
      label: profileReasoningEffort ? `跟随模型（${profileReasoningEffort}）` : '跟随模型',
      title: '用该模型在设置里配置的推理强度'
    },
    ...REASONING_EFFORT_LEVELS.map((level) => ({
      value: level as ReasoningEffort,
      label: REASONING_EFFORT_LABELS[level],
      title:
        effectiveProfile && clampReasoningEffortForModel(effectiveProfile.model, level) !== level
          ? `${effectiveProfile.model} 不支持 ${level}，会按 ${clampReasoningEffortForModel(effectiveProfile.model, level)} 发送`
          : `按 ${level} 发送推理强度`
    }))
  ]

  const hasContent = input.trim().length > 0 || images.length > 0
  const canSubmit = hasProfile && hasContent && !pickingPath

  return (
    <div className="agent-composer">
      <MessageQueueBar
        queue={queue}
        onRemove={onRemoveQueued}
        onClear={onClearQueue}
        onResume={onResumeQueue}
      />
      <div className="agent-composer-box">
        {slashRefs.length > 0 && (
          <div className="agent-attachments" aria-label="强制使用的技能/插件">
            {slashRefs.map((ref) => (
              <span
                key={`${ref.kind}:${ref.name}`}
                className={`agent-attachment-chip agent-slash-chip ${ref.kind}`}
              >
                <span className="agent-attachment-label" title={`强制使用${ref.kind === 'plugin' ? '插件' : '技能'}：${ref.name}`}>
                  {ref.kind === 'plugin' ? '🧩' : '⚡'} /{ref.name}
                </span>
                <button
                  type="button"
                  className="agent-attachment-remove"
                  aria-label="移除引用"
                  onClick={() => onRemoveSlashRef(`${ref.kind}:${ref.name}`)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        {attachments.length > 0 && (
          <div className="agent-attachments" aria-label="已附加文件">
            {attachments.map((att) => (
              <span key={att.path} className="agent-attachment-chip">
                <span className="agent-attachment-label" title={att.path}>
                  @
                  {att.kind === 'rule'
                    ? att.path
                    : workspaceRoot
                      ? toWorkspaceRelative(workspaceRoot, att.path!)
                      : att.path}
                </span>
                <button
                  type="button"
                  className="agent-attachment-remove"
                  aria-label="移除附件"
                  onClick={() => att.path && onRemoveAttachment(att.path)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        {images.length > 0 && (
          <div className="agent-image-strip" aria-label="已附加图片">
            {images.map((img) => (
              <span key={img.dataUrl} className="agent-image-chip">
                <img src={img.dataUrl} alt={img.name ?? '图片'} className="agent-image-thumb" />
                <button
                  type="button"
                  className="agent-image-remove"
                  aria-label="移除图片"
                  onClick={() => onRemoveImage(img.dataUrl)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        {showPicker && workspaceRoot && (
          <ContextPicker
            query={atMentionQuery}
            workspaceRoot={workspaceRoot}
            activeIndex={pickerActive}
            onActiveIndexChange={onPickerActiveChange}
            onPick={onPick}
            pickSignal={pickSignal}
            onRowCountChange={onPickerRowCount}
          />
        )}

        {showSlashPicker && (
          <SlashPicker
            query={slashQuery}
            workspaceRoot={workspaceRoot}
            activeIndex={slashActive}
            onActiveIndexChange={onSlashActiveChange}
            onPick={onSlashPick}
            pickSignal={slashPickSignal}
            onRowCountChange={onSlashRowCount}
          />
        )}

        <textarea
          ref={textareaRef}
          className="agent-composer-input"
          value={input}
          placeholder={
            !hasProfile
              ? '请先在设置中配置 Provider'
              : streaming
                ? '正在执行中；输入内容回车加入队列，当前任务结束后自动发送'
                : supportsVision
                  ? '规划、构建；@ 附加上下文，/ 引用技能或插件，可粘贴图片，Enter 发送，Shift+Enter 换行'
                  : '规划、构建；@ 附加上下文，/ 引用技能或插件，Enter 发送，Shift+Enter 换行'
          }
          disabled={!hasProfile || !!pickingPath}
          rows={3}
          onChange={(e) => onInputChange(e.target.value)}
          onSelect={onSyncCursor}
          onClick={onSyncCursor}
          onKeyUp={onSyncCursor}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onDragOver={(e) => {
            if (Array.from(e.dataTransfer.types).includes('Files')) e.preventDefault()
          }}
          onDrop={onDropFiles}
        />

        <div className="agent-composer-toolbar">
          <div className="agent-composer-toolbar-left">
            <div className="agent-composer-model-switcher" ref={modelMenuRef}>
              <button
                type="button"
                className="agent-composer-model-trigger"
                title={
                  !effectiveProfile
                    ? '未配置模型'
                    : streaming
                      ? '生成中无法切换模型'
                      : !canOpenMenu
                        ? `${effectiveProfile.name} · ${effectiveProfile.model}（仅此一个可用模型）`
                        : `${effectiveProfile.name} · ${effectiveProfile.model}（仅切换当前对话）`
                }
                disabled={modelSwitcherDisabled}
                aria-haspopup="listbox"
                aria-expanded={modelMenuOpen}
                onClick={() => setModelMenuOpen((open) => !open)}
              >
                <span>
                  {effectiveProfile ? `${effectiveProfile.name} · ${effectiveProfile.model}` : '未配置模型'}
                </span>
                {canOpenMenu && (
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
                    <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
              </button>
              {modelMenuOpen && profiles.length > 0 && (
                <div className="agent-composer-model-menu" role="listbox">
                  {profiles.map((profile) => {
                    const isActive = profile.id === effectiveProfile?.id
                    return (
                      <button
                        key={profile.id}
                        type="button"
                        className={`agent-composer-model-option${isActive ? ' active' : ''}`}
                        role="option"
                        aria-selected={isActive}
                        title={`${profile.name} · ${profile.model}`}
                        onClick={() => switchProfile(profile.id)}
                      >
                        <span className="agent-composer-model-check" aria-hidden>
                          {isActive ? '✓' : ''}
                        </span>
                        {profile.name} · {profile.model}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
            <label
              className="agent-composer-toolbar-accept"
              title="精简模式：只保留读/写/删文件、搜索、终端与后台任务、诊断、待办、提问等基础工具；系统提示词换成一段式极简文本，不注入记忆、技能、项目规则、知识库检索和延迟工具公告，显著减少 token 消耗。适合简单任务或小模型，复杂任务建议关闭。仅对桌面主 Agent 生效，不影响子 Agent、群聊和微信。开启后会自动关闭越狱模式（两者二选一）。"
            >
              <input
                type="checkbox"
                checked={leanMode}
                onChange={(e) => setLeanMode(e.target.checked)}
              />
              精简模式
            </label>
            <div className="agent-composer-reasoning" ref={reasoningMenuRef}>
              <button
                type="button"
                className="agent-composer-model-trigger"
                title={
                  !effectiveProfile
                    ? '未配置模型'
                    : !reasoningSupported
                      ? `${effectiveProfile.model} 不支持调节推理强度`
                      : '推理强度：仅对当前对话生效；选「跟随模型」则用模型设置里的值。不同厂商字段不同（OpenAI/Kimi/DeepSeek 走 reasoning_effort，Claude 换算成 thinking 预算），切档会影响前缀缓存命中。'
                }
                disabled={reasoningDisabled}
                aria-haspopup="listbox"
                aria-expanded={reasoningMenuOpen}
                onClick={() => setReasoningMenuOpen((open) => !open)}
              >
                <span>{reasoningTriggerLabel}</span>
                {!reasoningDisabled && (
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
                    <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
              </button>
              {reasoningMenuOpen && !reasoningDisabled && (
                <div className="agent-composer-model-menu" role="listbox">
                  {reasoningOptions.map((option) => {
                    const isActive = option.value === reasoningEffortValue
                    return (
                      <button
                        key={option.value || 'follow'}
                        type="button"
                        className={`agent-composer-model-option${isActive ? ' active' : ''}`}
                        role="option"
                        aria-selected={isActive}
                        title={option.title}
                        onClick={() => {
                          setReasoningMenuOpen(false)
                          if (!currentSessionId) return
                          setSessionReasoningEffort(
                            currentSessionId,
                            option.value === '' ? null : (option.value as ReasoningEffort)
                          )
                        }}
                      >
                        <span className="agent-composer-model-check" aria-hidden>
                          {isActive ? '✓' : ''}
                        </span>
                        {option.label}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
          <div className="agent-composer-toolbar-right">
            {pickingPath && <span className="agent-picking-hint">正在读取…</span>}
            <div className="agent-composer-context" ref={ringRef}>
              <ContextUsageRing
                breakdown={breakdown}
                open={contextOpen}
                onClick={() => setContextOpen((v) => !v)}
              />
            </div>
            {streaming ? (
              <>
                {canSubmit && (
                  <button
                    type="button"
                    className="agent-composer-send"
                    title="加入队列，当前任务结束后自动发送"
                    onClick={onSend}
                  >
                    排队
                  </button>
                )}
                <button type="button" className="agent-composer-send secondary" onClick={onStop}>
                  停止
                </button>
              </>
            ) : (
              <button type="button" className="agent-composer-send" disabled={!canSubmit} onClick={onSend}>
                发送
              </button>
            )}
          </div>
        </div>
      </div>
      <ContextUsagePopover
        open={contextOpen}
        onClose={() => setContextOpen(false)}
        breakdown={breakdown}
        usage={lastTokenUsage}
        anchorRef={ringRef}
      />
    </div>
  )
}
