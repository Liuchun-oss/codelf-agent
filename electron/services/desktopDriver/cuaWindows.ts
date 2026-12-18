// Windows 桌面驱动的 cua-driver 后端：
// 保留 Desktop* 工具的既有接口与坐标约定，内部把每个动作转给 cua-driver（后台 UIA 投递、
// 快照绑定 element_token、结构化 refusal）。旧的 PowerShell + .NET UIA 驱动（windows.ts）
// 只作为回退（未找到 cua-driver 可执行文件时）以及鼠标悬停这种 cua 没有的能力。

import { spawn } from 'child_process'
import { randomUUID } from 'crypto'
import {
  DesktopDriverError,
  type AbsoluteClickOptions,
  type DesktopDriver,
  type DriverActionResult,
  type KeyComboOptions,
  type LaunchResult,
  type MouseClickOptions,
  type MouseDragOptions,
  type MouseMoveOptions,
  type MouseScrollOptions,
  type ScreenScreenshotOptions,
  type ScreenScreenshotResult,
  type ScreenshotOptions,
  type ScreenshotResult,
  type SnapshotResult,
  type TypeMode,
  type UiNode,
  type WindowInfo
} from './index'
import { callCuaTool, type CuaCallResult } from './cuaClient'

// 与 DesktopScreenshot 默认值一致：快照截图与坐标读图统一在这个尺寸空间下，
// 模型从 DesktopSnapshot 拿到的 @(x,y) 与 DesktopScreenshot 读出的坐标才是同一个坐标系。
const SHOT_MAX_DIM = 1280

// UIA 里算「可填写」的角色（cua 的 actions 含 set_value 对很多非输入控件也成立，不能单独用）。
const EDITABLE_ROLES = new Set(['Edit', 'Document', 'ComboBox', 'Spinner'])

interface CuaWindowRow {
  window_id: number
  pid: number
  app_name?: string
  title?: string
  bounds?: { x: number; y: number; width: number; height: number }
  is_on_screen?: boolean
  minimized?: boolean
}

interface CuaElement {
  element_token?: string
  role?: string
  label?: string
  depth?: number
  automation_id?: string
  enabled?: boolean
  actions?: string[]
  frame?: { x: number; y: number; w: number; h: number }
  screenshot_frame?: { x: number; y: number; w: number; h: number }
}

function resultText(res: CuaCallResult): string {
  return res.text || JSON.stringify(res.structured ?? {})
}

function isBackgroundUnavailable(res: CuaCallResult): boolean {
  const code = (res.structured as { code?: unknown } | undefined)?.code
  if (code === 'background_unavailable') return true
  return /background_unavailable/i.test(resultText(res))
}

function windowsOf(res: CuaCallResult): CuaWindowRow[] {
  const sc = res.structured
  const rows = sc && Array.isArray(sc.windows) ? (sc.windows as CuaWindowRow[]) : []
  return rows.filter((r) => r && typeof r.window_id === 'number' && typeof r.pid === 'number')
}

function normalizeProcName(name: string): string {
  return name.toLowerCase().replace(/\.exe$/, '')
}

// cua 的键名词表与 codelf 的 combo 写法有差异，做一层映射。
function cuaKeyName(key: string): string {
  const map: Record<string, string> = {
    enter: 'return',
    return: 'return',
    esc: 'escape',
    escape: 'escape',
    del: 'delete',
    delete: 'delete',
    bs: 'backspace',
    backspace: 'backspace',
    ins: 'insert',
    insert: 'insert',
    pgup: 'pageup',
    pgdn: 'pagedown',
    pageup: 'pageup',
    pagedown: 'pagedown',
    space: 'space',
    spacebar: 'space',
    up: 'up',
    down: 'down',
    left: 'left',
    right: 'right',
    tab: 'tab',
    home: 'home',
    end: 'end'
  }
  return map[key] ?? key
}

function parseCombo(combo: string): { modifiers: string[]; key: string } {
  const parts = combo
    .split('+')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
  const modifiers: string[] = []
  let key = ''
  for (const p of parts) {
    if (p === 'ctrl' || p === 'control') modifiers.push('ctrl')
    else if (p === 'shift') modifiers.push('shift')
    else if (p === 'alt' || p === 'option') modifiers.push('alt')
    else if (p === 'win' || p === 'windows' || p === 'super' || p === 'cmd' || p === 'meta') modifiers.push('win')
    else key = p
  }
  return { modifiers, key: cuaKeyName(key) }
}

function encodePs(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

// 鼠标悬停是 cua 没有的能力（它只有 agent 光标 overlay 与 click）。沿用旧驱动的 PostMessage
// WM_MOUSEMOVE；旧驱动按客户区坐标投递，这里把图片坐标（= 窗口截图坐标）换算成客户区坐标。
function runPowerShell(script: string, timeoutMs = 15_000): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    const child = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodePs(script)],
      { windowsHide: true }
    )
    const timer = setTimeout(() => {
      child.kill()
      reject(new DesktopDriverError('PowerShell 执行超时'))
    }, timeoutMs)
    child.stdout?.on('data', (b: Buffer) => (stdout += b.toString('utf8')))
    child.stderr?.on('data', (b: Buffer) => (stderr += b.toString('utf8')))
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(new DesktopDriverError(err instanceof Error ? err.message : String(err)))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(stdout.trim())
      else reject(new DesktopDriverError(stderr.trim() || `PowerShell 退出码 ${code}`))
    })
  })
}

export class CuaWindowsDriver implements DesktopDriver {
  readonly platform: NodeJS.Platform = process.platform
  private readonly session = `codelf-${randomUUID().slice(0, 8)}`
  private readonly pidByHandle = new Map<string, number>()
  // 窗口截图的空间换算信息：window_bounds（屏幕像素）↔ 截图（可能缩放）像素
  private readonly shotScaleByHandle = new Map<string, number>()
  private readonly windowOriginByHandle = new Map<string, { x: number; y: number }>()
  private readonly clientOffsetByHandle = new Map<string, { x: number; y: number }>()
  // 最近一次全屏截图：screen 物理像素 ↔ 截图图片像素的比例（DesktopScreenClick 用）
  private desktopShotScale = 1

  private call(tool: string, args: Record<string, unknown> = {}): Promise<CuaCallResult> {
    return callCuaTool(tool, { ...args, session: this.session })
  }

  private rememberWindows(rows: CuaWindowRow[]): void {
    for (const row of rows) this.pidByHandle.set(String(row.window_id), row.pid)
  }

  private async refreshWindows(): Promise<CuaWindowRow[]> {
    const res = await this.call('list_windows')
    if (res.isError) throw new DesktopDriverError(resultText(res))
    const rows = windowsOf(res)
    this.rememberWindows(rows)
    return rows
  }

  private async pidOf(nativeHandle: string): Promise<number> {
    const cached = this.pidByHandle.get(nativeHandle)
    if (cached !== undefined) return cached
    const rows = await this.refreshWindows()
    const row = rows.find((r) => String(r.window_id) === nativeHandle)
    if (!row) throw new DesktopDriverError(`未找到窗口句柄对应的进程：${nativeHandle}`)
    return row.pid
  }

  private rememberShotMeta(res: CuaCallResult, nativeHandle: string): void {
    const sc = res.structured ?? {}
    const bounds = sc.window_bounds as { x?: number; y?: number; width?: number; height?: number } | undefined
    const shotW = Number(sc.screenshot_width)
    if (bounds && typeof bounds.width === 'number' && bounds.width > 0 && shotW > 0) {
      this.shotScaleByHandle.set(nativeHandle, shotW / bounds.width)
      this.windowOriginByHandle.set(nativeHandle, { x: Number(bounds.x) || 0, y: Number(bounds.y) || 0 })
    }
  }

  async launchApp(app: string, args: string[] = []): Promise<LaunchResult> {
    const payload: Record<string, unknown> = {}
    if (app.includes('!')) payload.aumid = app
    else if (/[\\/]/.test(app) || /\.exe$/i.test(app)) payload.path = app
    else payload.name = app
    if (args.length) payload.additional_arguments = args
    const res = await this.call('launch_app', payload)
    if (res.isError) throw new DesktopDriverError(resultText(res))
    const sc = res.structured ?? {}
    const rows = windowsOf(res)
    this.rememberWindows(rows)
    const pid = typeof sc.pid === 'number' ? sc.pid : 0
    const name = typeof sc.name === 'string' && sc.name ? sc.name : app
    return { processId: pid, processName: name }
  }

  async listWindows(): Promise<WindowInfo[]> {
    const rows = await this.refreshWindows()
    return rows
      .filter((w) => typeof w.title === 'string' && w.title.trim().length > 0)
      .map((w) => ({
        nativeHandle: String(w.window_id),
        title: w.title ?? '',
        processName: normalizeProcName(w.app_name ?? ''),
        processId: w.pid
      }))
  }

  async findWindow(query: {
    title?: string
    processName?: string
    nativeHandle?: string
  }): Promise<WindowInfo | null> {
    const windows = await this.listWindows()
    const wantProc = query.processName ? normalizeProcName(query.processName) : null
    const wantTitle = query.title?.toLowerCase()
    const match = windows.find((w) => {
      if (query.nativeHandle && w.nativeHandle !== query.nativeHandle) return false
      if (wantProc && normalizeProcName(w.processName) !== wantProc) return false
      if (wantTitle && !w.title.toLowerCase().includes(wantTitle)) return false
      return true
    })
    return match ?? null
  }

  async snapshot(nativeHandle: string, maxNodes: number): Promise<SnapshotResult> {
    const pid = await this.pidOf(nativeHandle)
    const res = await this.call('get_window_state', {
      pid,
      window_id: Number(nativeHandle),
      tree_format: 'elements',
      max_elements: maxNodes,
      max_image_dimension: SHOT_MAX_DIM
    })
    if (res.isError) throw new DesktopDriverError(resultText(res))
    this.rememberShotMeta(res, nativeHandle)
    const sc = res.structured ?? {}
    const elements = Array.isArray(sc.elements) ? (sc.elements as CuaElement[]) : []
    const nodes: UiNode[] = []
    for (const el of elements) {
      if (!el || typeof el.element_token !== 'string' || !el.element_token) continue
      const actions = Array.isArray(el.actions) ? el.actions : []
      const frame = el.frame
      const sf = el.screenshot_frame
      nodes.push({
        ref: el.element_token,
        role: el.role ?? 'Unknown',
        name: el.label ?? '',
        // cua 的 elements 数组本身就是可交互行。
        actionable: true,
        editable: EDITABLE_ROLES.has(el.role ?? '') && (actions.length === 0 || actions.includes('set_value')),
        enabled: el.enabled !== false,
        automationId: el.automation_id,
        depth: typeof el.depth === 'number' ? el.depth : undefined,
        bounds: frame ? { x: frame.x, y: frame.y, width: frame.w, height: frame.h } : undefined,
        // 截图坐标系（与 DesktopScreenshot 返回的图一致），可直接传给 DesktopMouse/DesktopDrag。
        center: sf ? { x: Math.round(sf.x + sf.w / 2), y: Math.round(sf.y + sf.h / 2) } : undefined
      })
    }
    return { nodes, truncated: sc.truncated === true }
  }

  async click(nativeHandle: string, ref: string): Promise<DriverActionResult> {
    void nativeHandle
    const res = await this.call('click', { element_token: ref })
    if (res.isError) return { ok: false, message: resultText(res) }
    return { ok: true, message: resultText(res) }
  }

  async type(
    nativeHandle: string,
    ref: string,
    text: string,
    submit: boolean,
    mode: TypeMode = 'auto'
  ): Promise<DriverActionResult> {
    if (mode === 'realKeystroke') {
      const pid = await this.pidOf(nativeHandle)
      const windowId = Number(nativeHandle)
      const typed = await this.call('type_text', {
        pid,
        window_id: windowId,
        text,
        literal: true,
        delivery_mode: 'foreground'
      })
      if (typed.isError) return { ok: false, message: resultText(typed) }
      if (submit) {
        const submitted = await this.pressKeyWithFallback({
          pid,
          window_id: windowId,
          key: 'return',
          delivery_mode: 'foreground'
        })
        if (submitted.isError) return { ok: false, message: resultText(submitted) }
      }
      return { ok: true, message: resultText(typed) }
    }
    let res = await this.call('set_value', { element_token: ref, value: text })
    if (res.isError) {
      // 没有 ValuePattern 的控件：退回 type_text（带 element_token 时同样走 UIA ValuePattern）。
      res = await this.call('type_text', { element_token: ref, text, literal: true })
    }
    if (res.isError) return { ok: false, message: resultText(res) }
    if (submit) {
      const submitted = await this.pressKeyWithFallback({ element_token: ref, key: 'return' })
      if (submitted.isError) return { ok: false, message: resultText(submitted) }
    }
    return { ok: true, message: resultText(res) }
  }

  private async pressKeyWithFallback(payload: Record<string, unknown>): Promise<CuaCallResult> {
    const res = await this.call('press_key', payload)
    if (res.isError && isBackgroundUnavailable(res)) {
      return this.call('press_key', { ...payload, delivery_mode: 'foreground' })
    }
    return res
  }

  private deliveryOf(mode: MouseClickOptions['mode'] | MouseDragOptions['mode']): 'background' | 'foreground' {
    return mode === 'real' ? 'foreground' : 'background'
  }

  async mouseClick(nativeHandle: string, options: MouseClickOptions): Promise<DriverActionResult> {
    const pid = await this.pidOf(nativeHandle)
    const delivery = this.deliveryOf(options.mode)
    const res = await this.call('click', {
      pid,
      window_id: Number(nativeHandle),
      x: options.x,
      y: options.y,
      button: options.button ?? 'left',
      ...(options.doubleClick ? { count: 2 } : {}),
      delivery_mode: delivery
    })
    if (res.isError) return { ok: false, message: this.withRetryHint(res, delivery) }
    return { ok: true, message: resultText(res) }
  }

  private withRetryHint(res: CuaCallResult, delivery: 'background' | 'foreground'): string {
    const text = resultText(res)
    if (delivery === 'background' && isBackgroundUnavailable(res)) {
      return `${text}\n\n（该窗口无法后台投递。可重试并传 mode:"real" 改用前台投递/真实光标。）`
    }
    return text
  }

  async mouseMove(nativeHandle: string, options: MouseMoveOptions): Promise<DriverActionResult> {
    // cua 没有原生 hover：走旧驱动的 PostMessage WM_MOUSEMOVE。
    // 旧驱动按客户区坐标投递，这里把截图坐标换算成客户区像素。
    try {
      const off = await this.clientOffsetOf(nativeHandle)
      const scale = this.shotScaleByHandle.get(nativeHandle) ?? 1
      const clientX = Math.round(options.x / scale - off.x)
      const clientY = Math.round(options.y / scale - off.y)
      const { WindowsDesktopDriver } = await import('./windows')
      const legacy = new WindowsDesktopDriver()
      return await legacy.mouseMove(nativeHandle, { ...options, x: clientX, y: clientY })
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '移动失败' }
    }
  }

  // 客户区原点相对窗口外框的偏移（屏幕像素），带缓存。
  private async clientOffsetOf(nativeHandle: string): Promise<{ x: number; y: number }> {
    const cached = this.clientOffsetByHandle.get(nativeHandle)
    if (cached) return cached
    const script = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type @"',
      'using System;',
      'using System.Runtime.InteropServices;',
      'public static class CliOff {',
      '  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }',
      '  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }',
      '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);',
      '  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);',
      '  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);',
      '}',
      '"@',
      `$h = [IntPtr]::new([int64]'${nativeHandle.replace(/'/g, "''")}')`,
      '$wr = New-Object CliOff+RECT',
      '[void][CliOff]::GetWindowRect($h, [ref]$wr)',
      '$cr = New-Object CliOff+RECT',
      '[void][CliOff]::GetClientRect($h, [ref]$cr)',
      '$pt = New-Object CliOff+POINT',
      '$pt.X = 0; $pt.Y = 0',
      '[void][CliOff]::ClientToScreen($h, [ref]$pt)',
      '@{ x = $pt.X - $wr.Left; y = $pt.Y - $wr.Top; cw = ($cr.Right - $cr.Left); ch = ($cr.Bottom - $cr.Top) } | ConvertTo-Json -Compress'
    ].join('\n')
    const raw = await runPowerShell(script, 10_000)
    const parsed = JSON.parse(raw) as { x: number; y: number }
    const off = { x: parsed.x, y: parsed.y }
    this.clientOffsetByHandle.set(nativeHandle, off)
    return off
  }

  async mouseDrag(nativeHandle: string, options: MouseDragOptions): Promise<DriverActionResult> {
    const pid = await this.pidOf(nativeHandle)
    const delivery = this.deliveryOf(options.mode)
    const res = await this.call('drag', {
      pid,
      window_id: Number(nativeHandle),
      from_x: options.fromX,
      from_y: options.fromY,
      to_x: options.toX,
      to_y: options.toY,
      button: options.button ?? 'left',
      ...(options.steps ? { steps: options.steps } : {}),
      delivery_mode: delivery
    })
    if (res.isError) return { ok: false, message: this.withRetryHint(res, delivery) }
    return { ok: true, message: resultText(res) }
  }

  async mouseScroll(nativeHandle: string, options: MouseScrollOptions): Promise<DriverActionResult> {
    const pid = await this.pidOf(nativeHandle)
    const delivery = this.deliveryOf(options.mode)
    const dx = options.deltaX ?? 0
    const dy = options.deltaY ?? 0
    const delta = Math.abs(dy) >= Math.abs(dx) ? dy : dx
    if (Math.round(delta) === 0) return { ok: true, message: 'no-op' }
    const direction = Math.abs(dy) >= Math.abs(dx) ? (dy < 0 ? 'up' : 'down') : dx < 0 ? 'left' : 'right'
    const amount = Math.min(50, Math.max(1, Math.round(Math.abs(delta))))
    const res = await this.call('scroll', {
      pid,
      window_id: Number(nativeHandle),
      direction,
      amount,
      by: 'line',
      x: options.x,
      y: options.y,
      delivery_mode: delivery
    })
    if (res.isError) return { ok: false, message: this.withRetryHint(res, delivery) }
    return { ok: true, message: resultText(res) }
  }

  async pressKeys(nativeHandle: string, options: KeyComboOptions): Promise<DriverActionResult> {
    const pid = await this.pidOf(nativeHandle)
    const windowId = Number(nativeHandle)
    const { modifiers, key } = parseCombo(options.combo)
    if (!key) return { ok: false, message: `无法解析组合键：${options.combo}` }
    const mode = options.mode
    const explicitForeground = mode === 'real'
    const backgroundOnly = mode === 'virtual'
    const payload: Record<string, unknown> = { pid, window_id: windowId }
    if (modifiers.length > 0) payload.keys = [...modifiers, key]
    else payload.key = key
    if (explicitForeground) payload.delivery_mode = 'foreground'

    const tool = modifiers.length > 0 ? 'hotkey' : 'press_key'
    let res = await this.call(tool, payload)
    // mode 未显式指定（auto/未传）：后台被拒时按 cua 的约定升级一次前台。
    if (res.isError && !backgroundOnly && !explicitForeground && isBackgroundUnavailable(res)) {
      res = await this.call(tool, { ...payload, delivery_mode: 'foreground' })
    }
    if (res.isError) return { ok: false, message: resultText(res) }
    return { ok: true, message: resultText(res) }
  }

  async screenshot(nativeHandle: string, options?: ScreenshotOptions): Promise<ScreenshotResult> {
    const pid = await this.pidOf(nativeHandle)
    const maxDim = options?.maxDimension && options.maxDimension > 0 ? Math.round(options.maxDimension) : SHOT_MAX_DIM
    const res = await this.call('get_window_state', {
      pid,
      window_id: Number(nativeHandle),
      include_accessibility_tree: false,
      max_image_dimension: maxDim
    })
    if (res.isError) throw new DesktopDriverError(resultText(res))
    this.rememberShotMeta(res, nativeHandle)
    const img = res.images[0]
    if (!img) throw new DesktopDriverError('cua-driver 未返回截图')
    const buffer = Buffer.from(img.base64, 'base64')
    const sc = res.structured ?? {}
    const imageWidth = Number(sc.screenshot_width) || 0
    const imageHeight = Number(sc.screenshot_height) || 0
    return {
      buffer,
      mime: img.mimeType || (typeof sc.screenshot_mime_type === 'string' ? sc.screenshot_mime_type : 'image/png'),
      imageWidth,
      imageHeight,
      // 坐标空间就是截图自身像素（DesktopMouse 等工具直接把读图坐标传给 cua），不再做缩放换算。
      clientWidth: imageWidth,
      clientHeight: imageHeight,
      scale: 1
    }
  }

  async bringToFront(nativeHandle: string): Promise<DriverActionResult> {
    const pid = await this.pidOf(nativeHandle)
    const res = await this.call('bring_to_front', { pid, window_id: Number(nativeHandle) })
    if (res.isError) return { ok: false, message: resultText(res) }
    return { ok: true, message: resultText(res) }
  }

  async screenshotScreen(options?: ScreenScreenshotOptions): Promise<ScreenScreenshotResult> {
    const maxDim = options?.maxDimension && options.maxDimension > 0 ? Math.round(options.maxDimension) : SHOT_MAX_DIM
    const res = await this.call('get_desktop_state', { max_image_dimension: maxDim })
    if (res.isError) throw new DesktopDriverError(resultText(res))
    const img = res.images[0]
    if (!img) throw new DesktopDriverError('cua-driver 未返回全屏截图')
    const buffer = Buffer.from(img.base64, 'base64')
    const sc = res.structured ?? {}
    const imageWidth = Number(sc.screenshot_width) || 0
    const imageHeight = Number(sc.screenshot_height) || 0
    const screenWidth = Number(sc.screen_width) || imageWidth
    const screenHeight = Number(sc.screen_height) || imageHeight
    const scale = screenWidth > 0 ? imageWidth / screenWidth : 1
    this.desktopShotScale = scale > 0 ? scale : 1
    return {
      buffer,
      mime: img.mimeType || (typeof sc.screenshot_mime_type === 'string' ? sc.screenshot_mime_type : 'image/png'),
      imageWidth,
      imageHeight,
      screenWidth,
      screenHeight,
      scale,
      originX: 0,
      originY: 0
    }
  }

  async mouseClickAbsolute(options: AbsoluteClickOptions): Promise<DriverActionResult> {
    // 入参是屏幕物理像素（codelf 既有契约）；cua 的 desktop 坐标读自 get_desktop_state 的截图
    // （可能被 max_image_dimension 缩小），按其说明会被驱动自动换算回全尺寸，所以这里换算回图片像素。
    const scale = this.desktopShotScale > 0 ? this.desktopShotScale : 1
    const res = await this.call('click', {
      scope: 'desktop',
      x: Math.round(options.x * scale),
      y: Math.round(options.y * scale),
      button: options.button ?? 'left',
      ...(options.doubleClick ? { count: 2 } : {})
    })
    if (res.isError) return { ok: false, message: resultText(res) }
    return { ok: true, message: resultText(res) }
  }

  async waitForWindow(
    query: { title?: string; processName?: string },
    timeoutMs: number
  ): Promise<WindowInfo | null> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = await this.findWindow(query)
      if (found) return found
      await new Promise((r) => setTimeout(r, 500))
    }
    return null
  }

  async closeApp(
    target: { processId?: number; nativeHandle?: string },
    force: boolean
  ): Promise<DriverActionResult> {
    let pid = target.processId
    if (!pid && target.nativeHandle) {
      const win = await this.findWindow({ nativeHandle: target.nativeHandle })
      pid = win?.processId
    }
    if (!pid) return { ok: false, message: '未提供有效的进程或窗口' }
    if (force) {
      // cua 的 kill_app 只允许杀「本次会话自己 launch_app 启动的 pid」；其它进程（例如
      // 用户自己打开的窗口，或 packaged 应用的 AppFrame 宿主进程）会拒绝，退回旧驱动的 Stop-Process。
      const res = await this.call('kill_app', { pid })
      if (!res.isError) return { ok: true, message: resultText(res) }
      const { WindowsDesktopDriver } = await import('./windows')
      const legacy = new WindowsDesktopDriver()
      return legacy.closeApp({ processId: pid }, true)
    }
    // 优雅关闭：cua 没有 CloseMainWindow，沿用旧驱动的 CloseMainWindow 逻辑。
    const { WindowsDesktopDriver } = await import('./windows')
    const legacy = new WindowsDesktopDriver()
    return legacy.closeApp({ processId: pid }, false)
  }
}
