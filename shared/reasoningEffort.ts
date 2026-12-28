import type { ProviderKind, ReasoningEffort } from './agentTypes'

// 各厂商的「推理强度」参数形态并不相通：
//   - OpenAI 系：顶层 reasoning_effort（Responses API 为 reasoning.effort），档位 low/medium/high
//   - Kimi K3：顶层 reasoning_effort，档位 low/high/max
//   - DeepSeek：thinking 开关 + reasoning_effort
//   - Anthropic：没有档位，只有 thinking.budget_tokens（token 预算）
// 这里集中判定「哪个模型支持推理强度」以及「选中的档位该用什么值发出去」，
// 让设置页、输入框下拉与主进程请求组装共用同一份规则。

export const REASONING_EFFORT_LEVELS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'max']

export const REASONING_EFFORT_LABELS: Record<ReasoningEffort, string> = {
  low: 'low（低）',
  medium: 'medium（中）',
  high: 'high（高）',
  max: 'max（最高）'
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORT_LEVELS as readonly string[]).includes(value)
}

// Kimi K3 支持顶层 reasoning_effort（low/high/max，默认 max），且始终思考。
export function isKimiReasoningModel(model: string): boolean {
  return /^kimi-k3/i.test(model.trim())
}

// OpenAI 只有 o 系与 gpt-5 系接受 reasoning_effort，其余模型（gpt-4o 等）传了会 400。
export function isOpenAIReasoningModel(model: string): boolean {
  const m = model.trim().toLowerCase()
  return /^o[134](-|$)/.test(m) || /^gpt-5/.test(m)
}

// Claude 的 extended thinking：3.7 与 4 系（sonnet/opus/haiku）支持 thinking.budget_tokens。
export function isAnthropicThinkingModel(model: string): boolean {
  const m = model.trim().toLowerCase()
  return /^claude-3-7/.test(m) || /^claude-(sonnet|opus|haiku)-4/.test(m)
}

export function supportsReasoningEffort(kind: ProviderKind, model: string): boolean {
  if (isKimiReasoningModel(model)) return true
  if (kind === 'deepseek') return true
  // 兼容网关（第三方中转 / 自建）的模型名五花八门，无法靠前缀判断，一律放开：
  // 只有用户选了档位（或配置里存了值）才会下发，端点不认这个字段时适配器会
  // 收到 400 后自动去掉参数重试并记住该端点（见 base.isReasoningParamRejectedError）。
  if (kind === 'openai-compatible') return true
  if (kind === 'openai' || kind === 'azure-openai') return isOpenAIReasoningModel(model)
  if (kind === 'anthropic') return isAnthropicThinkingModel(model)
  return false
}

// 把统一四档换算成该模型真正接受的档位：Kimi K3 没有 medium，OpenAI 没有 max。
export function clampReasoningEffortForModel(model: string, effort: ReasoningEffort): ReasoningEffort {
  if (isKimiReasoningModel(model)) return effort === 'medium' ? 'high' : effort
  if (isOpenAIReasoningModel(model)) return effort === 'max' ? 'high' : effort
  return effort
}

// 主进程请求组装用：模型不支持则返回 undefined（不下发任何参数）。
export function resolveRequestReasoningEffort(
  kind: ProviderKind,
  model: string,
  effort: ReasoningEffort | null | undefined
): ReasoningEffort | undefined {
  if (!effort || !supportsReasoningEffort(kind, model)) return undefined
  return clampReasoningEffortForModel(model, effort)
}

// Anthropic 的档位 → thinking.budget_tokens。Claude 要求 budget >= 1024 且 < max_tokens。
const ANTHROPIC_BUDGET: Record<ReasoningEffort, number> = {
  low: 2048,
  medium: 8192,
  high: 16384,
  max: 32000
}

export function anthropicThinkingBudget(
  effort: ReasoningEffort,
  maxTokens: number
): number | undefined {
  if (!Number.isFinite(maxTokens) || maxTokens <= 2048) return undefined
  return Math.min(ANTHROPIC_BUDGET[effort], Math.floor(maxTokens) - 1024)
}
