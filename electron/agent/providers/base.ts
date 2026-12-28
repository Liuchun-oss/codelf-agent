import type { AgentErrorCode, ReasoningEffort } from '@shared/agentTypes'
import { isProviderImageMime } from '../../../shared/imageMediaTypes'



export type ChatRole = 'system' | 'user' | 'assistant' | 'tool'


export interface ToolCallRequest {
  id: string
  name: string
  
  arguments: string
}

export interface ChatMessage {
  role: ChatRole
  content: string
  
  toolCalls?: ToolCallRequest[]
  
  toolCallId?: string
  
  // path：图片落盘后的本地路径（若有）。历史图片降载为占位文本时用它指引模型按需 read_file 回看。
  images?: { dataUrl: string; path?: string }[]
  
  reasoningContent?: string
}


export function parseDataUrl(dataUrl: string): { mediaType: string; base64: string } | null {
  const m = /^data:([^;,]+);base64,([A-Za-z0-9+/]*={0,2})$/s.exec(dataUrl)
  if (!m || m[2].length === 0 || m[2].length % 4 !== 0) return null
  return { mediaType: m[1], base64: m[2] }
}

function hasMatchingImageSignature(mediaType: string, base64: string): boolean {
  let bytes: Buffer
  try {
    bytes = Buffer.from(base64, 'base64')
  } catch {
    return false
  }
  const startsWith = (...signature: number[]): boolean =>
    signature.every((byte, index) => bytes[index] === byte)
  switch (mediaType.trim().toLowerCase()) {
    case 'image/png':
      return startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
    case 'image/jpeg':
      return startsWith(0xff, 0xd8, 0xff)
    case 'image/gif':
      return bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))
    case 'image/webp':
      return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
    default:
      return false
  }
}

// 发送前图片格式兜底闸门：Provider 只接受 png/jpeg/gif/webp（见 shared/imageMediaTypes），
// 白名单外的图片（read_file 读到 bmp/ico/avif 且转码失败、MCP 工具返回非标准 mime、
// 历史残留的旧数据）会让整条请求 400 被拒，而且那张坏图留在历史里会每轮重发、每轮被拒。
// 这里统一在发送前把它们换成占位文本：模型知道少了什么，也能按路径重新读取。
export function dropUnsupportedImages(messages: ChatMessage[]): ChatMessage[] {
  let touched = false
  const out = messages.map((m) => {
    const images = m.images
    if (!images?.length) return m
    const kept = images.filter((img) => {
      const parsed = parseDataUrl(img.dataUrl)
      return parsed
        ? isProviderImageMime(parsed.mediaType) && hasMatchingImageSignature(parsed.mediaType, parsed.base64)
        : false
    })
    if (kept.length === images.length) return m
    touched = true
    const dropped = images.filter((img) => !kept.includes(img))
    const paths = dropped.map((img) => img.path).filter((p): p is string => Boolean(p))
    const detail = paths.length
      ? `原文件：${paths.join('、')}，转成 PNG/JPEG 后可重新读取。`
      : '需转成 PNG/JPEG 后重新读取。'
    const note = `（已省略 ${dropped.length} 张格式不受支持或图片数据无效的图片：模型只接受有效的 PNG/JPEG/GIF/WebP。${detail}）`
    const content = m.content ? `${m.content}\n${note}` : note
    const { images: _drop, ...rest } = m
    void _drop
    return kept.length > 0 ? { ...rest, content, images: kept } : { ...rest, content }
  })
  return touched ? out : messages
}

// 清洗「孤儿」工具调用/结果，保证 tool_use 与 tool_result 严格配对后再发给 Provider。
// - 丢弃 toolCallId 未被任何前置 assistant.toolCalls 声明的孤儿 tool 结果消息；
// - 剔除 assistant.toolCalls 里「后面没有对应 tool 结果」的调用；若某 assistant 的
//   所有调用都无结果，则降级为普通 assistant 文本消息。
// 历史可能因异常中断/旧版持久化损坏而残留孤儿。OpenAI 兼容与 Anthropic 通道都必须
// 在发送前清洗：Anthropic 服务端对此零容忍（400: tool_use ids were found without
// tool_result blocks），OpenAI 侧亦应从源头保证消息序列合规。共享同一份实现避免分叉。
export function sanitizeToolMessages(messages: ChatMessage[]): ChatMessage[] {
  const declaredIds = new Set<string>()
  for (const m of messages) {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      for (const tc of m.toolCalls) declaredIds.add(tc.id)
    }
  }
  const resultIds = new Set<string>()
  for (const m of messages) {
    if (m.role === 'tool' && m.toolCallId) resultIds.add(m.toolCallId)
  }
  const out: ChatMessage[] = []
  for (const m of messages) {
    if (m.role === 'tool') {
      if (!m.toolCallId || !declaredIds.has(m.toolCallId)) continue
      out.push(m)
      continue
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const kept = m.toolCalls.filter((tc) => resultIds.has(tc.id))
      if (kept.length === 0) {
        const { toolCalls: _drop, ...rest } = m
        void _drop
        out.push({ ...rest })
      } else {
        out.push({ ...m, toolCalls: kept })
      }
      continue
    }
    out.push(m)
  }
  return out
}


export interface ToolDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface PromptCacheOptions {
  enabled: boolean
  
  ttl?: '5m' | '1h'
  
  cacheSystem?: boolean
  
  cacheMessages?: boolean
}

export interface ChatRequest {
  model: string
  messages: ChatMessage[]
  maxOutputTokens?: number
  temperature?: number
  tools?: ToolDef[]
  
  // 上层会话标识。目前仅 Dify 适配器使用，用于按会话隔离 conversation_id，
  // 支持多会话并发（多标签页/多 session 同时对话时互不串扰）。其他适配器忽略。
  sessionId?: string
  
  promptCacheKey?: string
  
  promptCache?: PromptCacheOptions
  
  thinking?: { type: 'enabled' | 'disabled' }
  
  reasoningEffort?: ReasoningEffort
  
  // 启用后改走 OpenAI Responses API，并注入 image_generation 托管工具，
  // 让模型可在对话中直接生成图片。
  imageGeneration?: boolean
}


export type StreamChunk =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_call_delta'
      index: number
      id?: string
      name?: string
      argumentsDelta?: string
    }
  | {
      // 模型通过 image_generation 托管工具生成的图片。
      // partial=true 为流式中间预览（base64），最终图 partial=false。
      type: 'image'
      base64: string
      mediaType: string
      partial: boolean
      index: number
    }
  | {
      type: 'usage'
      
      inputTokens?: number
      outputTokens?: number
      cacheReadInputTokens?: number
      cacheCreationInputTokens?: number
    }
  | { type: 'done'; finishReason?: string }

export abstract class BaseProviderAdapter {
  
  abstract streamChat(
    req: ChatRequest,
    signal?: AbortSignal
  ): AsyncGenerator<StreamChunk, void, unknown>
}


export class ProviderError extends Error {
  readonly code: AgentErrorCode
  readonly httpStatus?: number
  readonly retryable: boolean

  constructor(code: AgentErrorCode, message: string, httpStatus?: number, cause?: unknown, retryable = false) {
    super(message)
    this.name = 'ProviderError'
    this.code = code
    this.httpStatus = httpStatus
    this.retryable = retryable
    if (cause !== undefined) {
      ;(this as Error & { cause?: unknown }).cause = cause
    }
  }
}


export function mapHttpStatusToError(status: number, detail?: string): ProviderError {
  if (status === 401 || status === 403) {
    return new ProviderError('provider_auth', 'API Key 无效或无权访问', status)
  }
  if (status === 404) {
    return new ProviderError('provider_not_found', 'Base URL 错误，或模型/Deployment 不存在', status)
  }
  if (status === 429) {
    const lowered = (detail || '').toLowerCase()
    const looksLikeBalanceIssue =
      lowered.includes('余额不足') ||
      lowered.includes('余额为零') ||
      lowered.includes('欠费') ||
      lowered.includes('insufficient balance') ||
      lowered.includes('insufficient credit') ||
      lowered.includes('credit exhausted') ||
      lowered.includes('no credit')
    return new ProviderError(
      'provider_rate_limit',
      looksLikeBalanceIssue ? '账户余额或额度不足（429）' : '请求过于频繁，触发上游限流（429）',
      status,
      undefined,
      true
    )
  }
  if (status === 413) {
    // 网关（nginx/openresty 的 client_max_body_size）在转发前就拒绝，detail 是网关的 HTML 错误页，不回显。
    return new ProviderError(
      'unknown',
      '请求体超出网关大小限制（413）。通常是会话中累积的图片/大文件内容过多：可压缩上下文或开启新会话；若网关为自建 nginx/openresty，可加大 client_max_body_size。',
      status
    )
  }
  if (status >= 500) {
    return new ProviderError('provider_server', `服务端错误（${status}）`, status, undefined, true)
  }
  return new ProviderError('unknown', detail ? `请求失败（${status}）：${detail}` : `请求失败（${status}）`, status)
}

export function isAbortError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false
  const name = (e as { name?: unknown }).name
  return name === 'AbortError' || name === 'APIUserAbortError'
}

/** 判断是否为网络瞬断类错误，可安全重试 */
export function isTransientNetworkError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false
  if (isAbortError(e)) return false
  if (e instanceof ProviderError) {
    return e.retryable || e.code === 'network' || e.code === 'provider_timeout'
  }
  const code = (e as { code?: unknown })?.code
  if (
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EAI_AGAIN' ||
    code === 'EPIPE' ||
    code === 'UND_ERR_SOCKET'
  ) return true
  const msg = e instanceof Error ? e.message.toLowerCase() : ''
  if (
    msg.includes('fetch failed') ||
    msg.includes('socket hang up') ||
    msg.includes('other side closed') ||
    msg.includes('network socket disconnected')
  ) return true
  const cause = (e as { cause?: unknown })?.cause
  if (cause && cause !== e) return isTransientNetworkError(cause)
  return false
}


export function networkErrorToProviderError(e: unknown): ProviderError {
  const code = (e as { code?: unknown })?.code
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === 'EAI_AGAIN'
  ) {
    return new ProviderError('network', '网络不可达；请检查 Base URL、代理或防火墙设置', undefined, undefined, true)
  }
  const msg = e instanceof Error ? e.message : '未知错误'
  return new ProviderError('unknown', msg)
}


export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

// 基于 baseUrl 拼接 API 端点，保留 baseUrl 已有的路径段。
// 关键点：不能用 new URL('/v1/xxx', base)——绝对路径会丢掉 base 原有路径，
// 导致 GLM(.../api/paas/v4)、DashScope(.../compatible-mode/v1) 等带路径端点被打到不存在的 /v1 上（405）。
// 兼容两种填法：base 仅为根域名时补默认 /v1 前缀；已含路径时直接在其后追加。
export function buildEndpointUrl(baseUrl: string, suffix: string): string {
  const trimmed = normalizeBaseUrl(baseUrl)
  if (!trimmed) return ''
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return ''
  }
  const path = url.pathname.replace(/\/+$/, '')
  const cleanSuffix = suffix.replace(/^\/+/, '')
  url.pathname = path === '' ? `/v1/${cleanSuffix}` : `${path}/${cleanSuffix}`
  return url.href
}

// 进程级缓存：记住哪些端点（按 baseUrl）会因 SDK 默认 User-Agent 被网关
// （如 Cloudflare 前置的 new-api）拦截返回 403，需要改用中性 UA。一旦探测到，
// 整个进程生命周期内对该端点直接用中性 UA，避免每轮提问都先吃一次 403 再重试。
export const NEUTRAL_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'
const neutralUaEndpoints = new Set<string>()

export function endpointNeedsNeutralUa(baseUrl: string): boolean {
  return neutralUaEndpoints.has(normalizeBaseUrl(baseUrl))
}

export function markEndpointNeutralUa(baseUrl: string): void {
  neutralUaEndpoints.add(normalizeBaseUrl(baseUrl))
}

// 进程级缓存：记住哪些端点（按 baseUrl）严格校验请求体、拒绝 OpenAI 专有的
// prompt_cache_key 字段（部分中转网关返回 400 UNKNOWN_FIELD）。一旦探测到，
// 整个进程生命周期内对该端点直接不带该字段，避免每轮提问都先吃一次 400 再重试。
const rejectCacheKeyEndpoints = new Set<string>()

export function endpointRejectsPromptCacheKey(baseUrl: string): boolean {
  return rejectCacheKeyEndpoints.has(normalizeBaseUrl(baseUrl))
}

export function markEndpointRejectsPromptCacheKey(baseUrl: string): void {
  rejectCacheKeyEndpoints.add(normalizeBaseUrl(baseUrl))
}

// 进程级缓存：记住哪些端点不接受推理强度参数（OpenAI 系的 reasoning_effort /
// reasoning，Claude 的 thinking 预算）。兼容网关大多不认识这些字段，一旦探测到就
// 在整个进程生命周期内不再下发，避免每轮提问都先吃一次 400 再重试。
const rejectReasoningEndpoints = new Set<string>()

export function endpointRejectsReasoningEffort(baseUrl: string): boolean {
  return rejectReasoningEndpoints.has(normalizeBaseUrl(baseUrl))
}

export function markEndpointRejectsReasoningEffort(baseUrl: string): void {
  rejectReasoningEndpoints.add(normalizeBaseUrl(baseUrl))
}

// 判断某个 400 是否因为端点不接受推理强度参数。各家报错文案不一：
//   OpenAI:   Unsupported parameter: 'reasoning_effort' is not supported with this model.
//   严格网关: {"code":"UNKNOWN_FIELD","message":"未知请求字段：reasoning_effort"}
//   Claude:   thinking.budget_tokens: ... (或不支持 thinking 的端点直接 400)
export function isReasoningParamRejectedError(e: unknown): boolean {
  const status = (e as { status?: unknown })?.status
  if (status !== undefined && status !== 400) return false
  const msg = (e instanceof Error ? e.message : typeof e === 'string' ? e : '').toLowerCase()
  return msg.includes('reasoning_effort') || msg.includes('reasoning.effort') || /\breasoning\b/.test(msg) || msg.includes('thinking')
}


export function sdkErrorToProviderError(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e
  if (isAbortError(e)) return new ProviderError('cancelled', '已取消')

  const status = (e as { status?: unknown })?.status
  if (typeof status === 'number') {
    return mapHttpStatusToError(status, e instanceof Error ? e.message : undefined)
  }

  const name = (e as { name?: unknown })?.name
  if (name === 'APIConnectionTimeoutError') {
    return new ProviderError('provider_timeout', '请求超时；可在设置中调大超时时间', undefined, undefined, true)
  }
  const cause = (e as { cause?: unknown })?.cause
  return networkErrorToProviderError(cause ?? e)
}
