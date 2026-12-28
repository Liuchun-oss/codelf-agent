import { useEffect, useRef, useState } from 'react'
import type { ReasoningEffort } from '@shared/agentTypes'
import {
  REASONING_EFFORT_LABELS,
  REASONING_EFFORT_LEVELS,
  clampReasoningEffortForModel,
  supportsReasoningEffort
} from '@shared/reasoningEffort'
import { useAgentStore } from '@/stores/agentStore'

/**
 * 推理强度选择器（首页）：只决定「新对话」的推理强度，创建对话后可在对话内单独调整。
 * 与模型选择器一样，这里写的是新对话的预设，不动已存在的对话。
 */
export default function ReasoningPicker(): JSX.Element {
  const activeProfile = useAgentStore((s) => s.activeProfile)
  const value = useAgentStore((s) => s.newSessionReasoningEffort)
  const setValue = useAgentStore((s) => s.setNewSessionReasoningEffort)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [open])

  const supported = !!activeProfile && supportsReasoningEffort(activeProfile.kind, activeProfile.model)
  const profileEffort = activeProfile?.reasoningEffort ?? null
  const disabled = !supported

  const label = value ? `推理强度：${value}` : '推理强度：跟随模型'

  const options: { value: '' | ReasoningEffort; label: string; hint: string }[] = [
    {
      value: '',
      label: '跟随模型',
      hint: profileEffort ? `用模型配置里的 ${profileEffort}` : '用模型配置里的值'
    },
    ...REASONING_EFFORT_LEVELS.map((level) => {
      const clamped = activeProfile ? clampReasoningEffortForModel(activeProfile.model, level) : level
      return {
        value: level as ReasoningEffort,
        label: REASONING_EFFORT_LABELS[level],
        hint: clamped !== level ? `${activeProfile?.model} 不支持 ${level}，会按 ${clamped} 发送` : `按 ${level} 发送`
      }
    })
  ]

  return (
    <div className="cwd-picker" ref={rootRef}>
      <button
        type="button"
        className="cwd-picker-trigger"
        title={
          !activeProfile
            ? '未配置模型'
            : !supported
              ? `${activeProfile.model} 不支持调节推理强度`
              : '推理强度（新对话的默认值）：不同厂商字段不同，OpenAI/Kimi/DeepSeek 走 reasoning_effort，Claude 换算成 thinking 预算；端点不认会自动去掉参数重试。'
        }
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <path d="M12 3a9 9 0 1 0 9 9" strokeLinecap="round" />
          <path d="M12 7v5l3 2" strokeLinecap="round" />
        </svg>
        <span className="cwd-picker-label">{label}</span>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M6 9l6 6 6-6" strokeLinecap="round" />
        </svg>
      </button>

      {open && !disabled && (
        <div className="cwd-picker-menu">
          {options.map((o) => (
            <button
              key={o.value || 'follow'}
              type="button"
              className={`cwd-picker-item${o.value === (value ?? '') ? ' active' : ''}`}
              title={o.hint}
              onClick={() => {
                setValue(o.value === '' ? null : (o.value as ReasoningEffort))
                setOpen(false)
              }}
            >
              <span className="cwd-picker-item-name">{o.label}</span>
              <span className="cwd-picker-item-path">{o.hint}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
