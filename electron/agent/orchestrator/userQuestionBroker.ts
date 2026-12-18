import type { UserQuestionResponse } from '@shared/agentTypes'

// 问答类工具（AskUserQuestion / ask_user）等待用户回复的上限：超时后自动回填，让模型自行决定。
export const USER_QUESTION_TIMEOUT_MS = 5 * 60 * 1000

interface PendingQuestion {
  resolve: (r: UserQuestionResponse) => void
  timer?: ReturnType<typeof setTimeout>
}

export class UserQuestionBroker {
  private pending = new Map<string, PendingQuestion>()
  // 早到回答缓冲：与权限/文件变更 broker 同理，防止同步回填发生在 wait 之前导致丢失。
  private preResolved = new Map<string, UserQuestionResponse>()

  wait(requestId: string, signal?: AbortSignal, timeoutMs?: number): Promise<UserQuestionResponse> {
    return new Promise<UserQuestionResponse>((resolve) => {
      const early = this.preResolved.get(requestId)
      if (early !== undefined) {
        this.preResolved.delete(requestId)
        resolve(early)
        return
      }
      if (signal?.aborted) {
        resolve({ answer: '', cancelled: true })
        return
      }
      const timer = timeoutMs
        ? setTimeout(() => this.settle(requestId, { answer: '', timedOut: true }), timeoutMs)
        : undefined
      this.pending.set(requestId, { resolve, timer })
      signal?.addEventListener('abort', () => this.settle(requestId, { answer: '', cancelled: true }), {
        once: true
      })
    })
  }

  resolve(requestId: string, response: UserQuestionResponse): void {
    this.settle(requestId, response)
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) this.settle(id, { answer: '', cancelled: true })
    this.preResolved.clear()
  }

  private settle(requestId: string, response: UserQuestionResponse): void {
    const entry = this.pending.get(requestId)
    if (entry) {
      this.pending.delete(requestId)
      if (entry.timer) clearTimeout(entry.timer)
      entry.resolve(response)
      return
    }
    this.preResolved.set(requestId, response)
  }
}
