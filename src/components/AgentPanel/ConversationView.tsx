import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ContextAttachment, ImageAttachment } from '@shared/agentTypes'
import { useUiStore } from '@/stores/uiStore'
import { useAgentStore } from '@/stores/agentStore'
import { toast } from '@/stores/toastStore'
import { pathsEqual } from '@/utils/path'
import MessageList from './MessageList'
import AgentComposer from './AgentComposer'
import AgentsMdHint from './AgentsMdHint'
import { detectAtMention, removeAtMention } from './atMention'
import {
  detectSlashCommand,
  removeSlashCommand,
  buildForcedInstruction,
  type SlashReference
} from './slashCommand'
import type { PickItem } from './ContextPicker'
import type { SlashItem } from './SlashPicker'
import {
  appendAttachment,
  loadFileAttachment,
  loadFolderAttachment,
  buildRuleAttachment
} from './contextAttachment'
import { fileToImageAttachment, appendImage } from './imageAttachment'

interface ConversationViewProps {
  /** 当前对话使用的工作目录（@ 文件选择等依赖它），可为空 */
  cwd?: string | null
  /** 挂载/切换会话时自动聚焦输入框（首页全宽聊天用；侧边 dock 不抢编辑器焦点） */
  autoFocus?: boolean
}

/**
 * 对话视图：消息流 + 输入框。
 * 被 AgentPanel（右侧 dock）与 HomeScreen（全宽聊天）共用。
 */
export default function ConversationView({ cwd, autoFocus }: ConversationViewProps): JSX.Element {
  const [input, setInput] = useState('')
  const [cursor, setCursor] = useState(0)
  const [pickerActive, setPickerActive] = useState(0)
  const [attachments, setAttachments] = useState<ContextAttachment[]>([])
  const [images, setImages] = useState<ImageAttachment[]>([])
  const [pickSignal, setPickSignal] = useState(0)
  const [pickerRowCount, setPickerRowCount] = useState(0)
  const [pickingPath, setPickingPath] = useState<string | null>(null)
  const [slashRefs, setSlashRefs] = useState<SlashReference[]>([])
  const [slashActive, setSlashActive] = useState(0)
  const [slashPickSignal, setSlashPickSignal] = useState(0)
  const [slashRowCount, setSlashRowCount] = useState(0)

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  const workspaceRoot = cwd ?? undefined

  const streaming = useAgentStore((s) => s.streaming)
  const messages = useAgentStore((s) => s.messages)
  const currentSessionId = useAgentStore((s) => s.currentSessionId)
  const activeProfile = useAgentStore((s) => s.activeProfile)
  const sendMessage = useAgentStore((s) => s.sendMessage)
  const stop = useAgentStore((s) => s.stop)
  const compactContext = useAgentStore((s) => s.compactContext)
  const queue = useAgentStore((s) => s.sessionQueues[s.currentSessionId])
  const removeQueuedMessage = useAgentStore((s) => s.removeQueuedMessage)
  const clearQueue = useAgentStore((s) => s.clearQueue)
  const resumeQueue = useAgentStore((s) => s.resumeQueue)

  const syncCursor = useCallback((): void => {
    const el = textareaRef.current
    if (el) setCursor(el.selectionStart ?? 0)
  }, [])

  const atMention = useMemo(() => detectAtMention(input, cursor), [input, cursor])

  // 执行中也可用 @ / 引用：消息会被排队，等当前任务结束后带着附件一起发出。
  const showPicker = !!atMention && !!workspaceRoot && pickingPath === null

  const slashCommand = useMemo(() => detectSlashCommand(input, cursor), [input, cursor])

  // @ 提及优先：两者都命中时不展示斜线面板，避免冲突。
  const showSlashPicker = !!slashCommand && !atMention && pickingPath === null

  useEffect(() => {
    setSlashActive(0)
  }, [slashCommand?.query, showSlashPicker])

  useEffect(() => {
    if (!showSlashPicker) setSlashPickSignal(0)
  }, [showSlashPicker])

  useEffect(() => {
    setPickerActive(0)
  }, [atMention?.query, showPicker])

  useEffect(() => {
    if (!showPicker) setPickSignal(0)
  }, [showPicker])

  // 打开/切换会话时聚焦输入框，到手即可打字
  useEffect(() => {
    if (!autoFocus) return
    const el = textareaRef.current
    if (el && !el.disabled) el.focus()
  }, [autoFocus, currentSessionId])

  const hasProfile = !!activeProfile
  // 旧会话的消息是按需读盘的：补齐前不要展示空状态占位。
  const loadingSessionMessages = useAgentStore((s) => !!s.sessionMessagesLoading[currentSessionId])
  const empty = messages.length === 0 && !loadingSessionMessages
  const openTabs = useAgentStore((s) => s.openTabs)
  const sessions = useAgentStore((s) => s.sessions)
  const activeSessionOpen = !!currentSessionId && openTabs.includes(currentSessionId)
  const activeSessionExists = sessions.some((session) => session.id === currentSessionId)
  const noSession = !activeSessionOpen || !activeSessionExists

  const applyPick = useCallback(
    async (item: PickItem): Promise<void> => {
      if (pickingPath) return
      setPickingPath(item.id)
      try {
        const att =
          item.kind === 'rule'
            ? buildRuleAttachment(item.name, item.ruleBody)
            : item.kind === 'folder' && workspaceRoot
              ? await loadFolderAttachment(item.id, workspaceRoot)
              : await loadFileAttachment(item.id)
        if (!att) return

        if (atMention) {
          const { text, cursor: nextCur } = removeAtMention(input, atMention)
          setInput(text)
          requestAnimationFrame(() => {
            const el = textareaRef.current
            if (el) {
              el.focus()
              el.setSelectionRange(nextCur, nextCur)
              setCursor(nextCur)
            }
          })
        }

        setAttachments((prev) => appendAttachment(prev, att))
      } finally {
        setPickingPath(null)
      }
    },
    [pickingPath, atMention, input, workspaceRoot]
  )

  const supportsVision = !!activeProfile?.supportsVision

  const applySlashPick = useCallback(
    (item: SlashItem): void => {
      if (slashCommand) {
        const { text, cursor: nextCur } = removeSlashCommand(input, slashCommand)
        setInput(text)
        requestAnimationFrame(() => {
          const el = textareaRef.current
          if (el) {
            el.focus()
            el.setSelectionRange(nextCur, nextCur)
            setCursor(nextCur)
          }
        })
      }
      // 动作型指令：立即执行，不加入引用、不塞进输入框。
      if (item.kind === 'action') {
        if (item.action === 'compact') void compactContext()
        return
      }
      const ref: SlashReference = {
        kind: item.kind === 'plugin' ? 'plugin' : 'skill',
        name: item.name,
        pluginSkills: item.pluginSkills,
        pluginMcpServers: item.pluginMcpServers
      }
      setSlashRefs((prev) => {
        if (prev.some((r) => r.kind === ref.kind && r.name === ref.name)) return prev
        return [...prev, ref]
      })
    },
    [slashCommand, input, compactContext]
  )

  const onSend = (): void => {
    const trimmed = input.trim()
    const hasImages = images.length > 0
    if (!trimmed && !hasImages && slashRefs.length === 0) return
    if (atMention) {
      toast.warn('请先完成 @ 文件选择或删除 @ 提及')
      return
    }
    const forced = buildForcedInstruction(slashRefs)
    const message = forced ? (trimmed ? `${forced}\n\n${trimmed}` : forced) : trimmed
    if (!message && !hasImages) return
    const toSend = attachments.length > 0 ? [...attachments] : undefined
    const imgs = hasImages ? [...images] : undefined
    // 执行中的发送由 store 自动转入队列，这里无需区分状态。
    void sendMessage(message, toSend, imgs)
    setInput('')
    setCursor(0)
    setAttachments([])
    setImages([])
    setSlashRefs([])
  }

  const onPaste = useCallback(
    async (e: React.ClipboardEvent<HTMLTextAreaElement>): Promise<void> => {
      const items = Array.from(e.clipboardData?.items ?? [])
      const imageItems = items.filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
      if (imageItems.length === 0) return
      e.preventDefault()
      if (!supportsVision) {
        toast.warn('当前模型不支持图片输入')
        return
      }
      for (const it of imageItems) {
        const file = it.getAsFile()
        if (!file) continue
        const att = await fileToImageAttachment(file)
        if (att) setImages((prev) => appendImage(prev, att))
      }
    },
    [supportsVision]
  )

  const insertAtCursor = useCallback(
    (text: string): void => {
      const el = textareaRef.current
      const start = el?.selectionStart ?? input.length
      const end = el?.selectionEnd ?? input.length
      const next = input.slice(0, start) + text + input.slice(end)
      setInput(next)
      const caret = start + text.length
      requestAnimationFrame(() => {
        const node = textareaRef.current
        if (node) {
          node.focus()
          node.setSelectionRange(caret, caret)
          setCursor(caret)
        }
      })
    },
    [input]
  )

  const onDropFiles = useCallback(
    (e: React.DragEvent<HTMLTextAreaElement>): void => {
      const files = Array.from(e.dataTransfer?.files ?? [])
      if (files.length === 0) return
      const paths = files
        .map((f) => window.lc.getPathForFile(f))
        .filter((p) => p.length > 0)
      if (paths.length === 0) return
      e.preventDefault()
      const sep = input.length > 0 && !/\s$/.test(input.slice(0, textareaRef.current?.selectionStart ?? input.length)) ? ' ' : ''
      insertAtCursor(sep + paths.join(' ') + ' ')
    },
    [input, insertAtCursor]
  )

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    // IME 组词期间的按键（含回车选候选词）不触发发送/选择器操作
    if (e.nativeEvent.isComposing) return
    if (showSlashPicker) {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (slashCommand) {
          const { text, cursor: nextCur } = removeSlashCommand(input, slashCommand)
          setInput(text)
          setCursor(nextCur)
        }
        return
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSlashActive((i) => (slashRowCount > 0 ? Math.min(i + 1, slashRowCount - 1) : 0))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSlashActive((i) => Math.max(0, i - 1))
        return
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault()
        setSlashPickSignal((n) => n + 1)
        return
      }
    }

    if (showPicker) {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (atMention) {
          const { text, cursor: nextCur } = removeAtMention(input, atMention)
          setInput(text)
          setCursor(nextCur)
        }
        return
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setPickerActive((i) => (pickerRowCount > 0 ? Math.min(i + 1, pickerRowCount - 1) : 0))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setPickerActive((i) => Math.max(0, i - 1))
        return
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        setPickSignal((n) => n + 1)
        return
      }
      if (e.key === 'Tab') {
        e.preventDefault()
        setPickSignal((n) => n + 1)
        return
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      onSend()
    }
  }

  return (
    <>
      <div className="agent-panel-main">
        <div className="agent-panel-scroll" ref={scrollRef}>
          {noSession ? (
            <div className="agent-placeholder">
              <p className="agent-placeholder-title">没有打开的对话</p>
              <p>点击历史记录打开对话，或新建一个对话开始。</p>
            </div>
          ) : empty ? (
            <div className="agent-placeholder">
              {hasProfile ? (
                <>
                  <p className="agent-placeholder-title">Agent</p>
                  <p>
                    已连接 {activeProfile?.name}（{activeProfile?.model}）
                  </p>
                  <p>
                    在下方输入任务；<code>@文件</code> 附加上下文。变更会以卡片形式出现在对话流中。
                  </p>
                  <AgentsMdHint workspaceRoot={workspaceRoot} />
                </>
              ) : (
                <>
                  <p>尚未配置 AI Provider。</p>
                  <button className="btn" onClick={() => useUiStore.getState().setShowSettings(true)}>
                    前往设置配置
                  </button>
                </>
              )}
            </div>
          ) : (
            <MessageList key={currentSessionId} scrollContainerRef={scrollRef} />
          )}
        </div>
      </div>

      {!noSession && (
        <AgentComposer
          workspaceRoot={workspaceRoot}
          input={input}
          cursor={cursor}
          attachments={attachments}
          images={images}
          supportsVision={supportsVision}
          pickingPath={pickingPath}
          showPicker={showPicker}
          pickerActive={pickerActive}
          pickSignal={pickSignal}
          atMentionQuery={atMention?.query ?? ''}
          slashRefs={slashRefs}
          showSlashPicker={showSlashPicker}
          slashQuery={slashCommand?.query ?? ''}
          slashActive={slashActive}
          slashPickSignal={slashPickSignal}
          hasProfile={hasProfile}
          streaming={streaming}
          queue={queue}
          textareaRef={textareaRef}
          onInputChange={setInput}
          onSyncCursor={syncCursor}
          onKeyDown={onKeyDown}
          onPaste={(e) => void onPaste(e)}
          onDropFiles={onDropFiles}
          onSend={onSend}
          onStop={stop}
          onRemoveQueued={removeQueuedMessage}
          onClearQueue={clearQueue}
          onResumeQueue={resumeQueue}
          onPick={(item) => void applyPick(item)}
          onPickerActiveChange={setPickerActive}
          onPickerRowCount={setPickerRowCount}
          onSlashPick={applySlashPick}
          onSlashActiveChange={setSlashActive}
          onSlashRowCount={setSlashRowCount}
          onRemoveSlashRef={(id) =>
            setSlashRefs((prev) => prev.filter((r) => `${r.kind}:${r.name}` !== id))
          }
          onRemoveAttachment={(path) =>
            setAttachments((prev) => prev.filter((a) => !(a.path && pathsEqual(a.path, path))))
          }
          onRemoveImage={(dataUrl) => setImages((prev) => prev.filter((i) => i.dataUrl !== dataUrl))}
        />
      )}
    </>
  )
}
