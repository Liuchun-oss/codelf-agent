import { app, BrowserWindow, shell, ipcMain, nativeImage, protocol, dialog } from 'electron'
import { join } from 'path'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { registerFileIpc } from '../ipc/file'
import { registerTerminalIpc } from '../ipc/terminal'
import { registerInlineRunIpc } from '../ipc/inlineRun'
import { registerAgentModule } from '../agent'
import { registerLspIpc } from '../ipc/lsp'
import { registerWatcherIpc } from '../ipc/watcher'
import { registerSearchIpc } from '../ipc/search'
import { registerSemanticIpc } from '../ipc/semantic'
import { registerKnowledgeIpc } from '../ipc/knowledge'
import { registerGitIpc } from '../ipc/git'
import { registerPythonIpc } from '../ipc/pythonEnv'
import { registerEnvIpc } from '../ipc/env'
import { buildAppMenu } from '../menu'
import { registerWindowIpc } from '../ipc/window'
import { registerAppIpc } from '../ipc/app'
import { ensureTray, destroyTray } from './tray'
import { registerChannelsIpc } from '../ipc/channels'
import { registerScheduleIpc } from '../ipc/schedule'
import { registerRoomIpc } from '../ipc/room'
import { registerTakeoverIpc } from '../ipc/takeover'
import { initChannels } from '../channels/index'
import { initLogging } from '../logger'
import { setLocalWriteTarget } from '../services/localWriteRegistry'
import { resumeVideoTasksOnStartup } from '../services/videoTaskQueue'
import { resumeSchedulesOnStartup } from '../services/scheduleQueue'
import { resumeRoomsOnStartup } from '../services/roomStore'
import { BROWSER_PREVIEW_SCHEME, readBrowserPreview } from '../services/browserPreviewImage'
import { ARTIFACT_FILE_SCHEME, readArtifactFile } from '../services/artifactFileServer'
import { cleanupRendererBoundResources } from '../services/appLifecycle'
import { resetBackgroundTerminalTasks } from '../services/backgroundTerminalTasks'
import { resetHeadlessRuns } from '../services/headlessTerminal'
import { migrateUserDataDir } from '../services/brandMigration'
import { initUpdater, checkForUpdates } from '../services/updater'
import { APP_NAME } from '@shared/appConfig'

protocol.registerSchemesAsPrivileged([
  {
    scheme: BROWSER_PREVIEW_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      bypassCSP: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  },
  {
    scheme: ARTIFACT_FILE_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
])

const useCustomTitleBar = process.platform === 'win32'

let mainWindow: BrowserWindow | null = null

let allowClose = false
let isQuitting = false

interface WindowState {
  width: number
  height: number
  x?: number
  y?: number
  maximized?: boolean
}

function windowStateFile(): string {
  return join(app.getPath('userData'), 'window-state.json')
}

function loadWindowState(): WindowState {
  try {
    const raw = readFileSync(windowStateFile(), 'utf-8')
    const s = JSON.parse(raw) as WindowState
    if (typeof s.width === 'number' && typeof s.height === 'number') return s
  } catch {
    /* 读取窗口状态失败则用默认尺寸 */
  }
  return { width: 1400, height: 900 }
}

function saveWindowState(win: BrowserWindow): void {
  try {
    const maximized = win.isMaximized()
    const bounds = win.getNormalBounds()
    const state: WindowState = { ...bounds, maximized }
    writeFileSync(windowStateFile(), JSON.stringify(state))
  } catch {
    /* 保存窗口状态失败不致命 */
  }
}

function resolveAppIconPath(): string | undefined {
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, 'icon.ico'), join(process.resourcesPath, 'icon.png')]
    : [
        join(__dirname, '../../resources/icon.ico'),
        join(__dirname, '../../resources/icon.png')
      ]
  return candidates.find((p) => existsSync(p))
}

function createWindow(): void {
  const saved = loadWindowState()
  const iconPath = resolveAppIconPath()

  mainWindow = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    x: saved.x,
    y: saved.y,
    minWidth: 1024,
    minHeight: 640,
    title: APP_NAME,
    backgroundColor: '#1e1e1e',
    show: false,
    frame: !useCustomTitleBar,
    autoHideMenuBar: useCustomTitleBar,
    ...(iconPath ? { icon: nativeImage.createFromPath(iconPath) } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true
    }
  })

  if (saved.maximized) mainWindow.maximize()

  if (useCustomTitleBar) {
    mainWindow.setMenuBarVisibility(false)
  }
  const notifyMaximized = (): void => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window:maximized', mainWindow.isMaximized())
    }
  }
  mainWindow.on('maximize', notifyMaximized)
  mainWindow.on('unmaximize', notifyMaximized)

  
  setLocalWriteTarget(mainWindow.webContents)
  mainWindow.on('closed', () => setLocalWriteTarget(null))

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
    // 启动后延迟静默检查更新（仅打包环境），避开冷启动高峰，不打断用户。
    if (app.isPackaged) {
      setTimeout(() => void checkForUpdates(true), 30_000)
    }
    // 恢复上次未完成的视频生成任务，继续后台轮询。
    resumeVideoTasksOnStartup()
    // 恢复定时任务调度：清残留 running、补跑错过的任务、重算下次执行并启动循环。
    resumeSchedulesOnStartup()
    // 加载群聊定义（懒加载引擎；半途崩溃的循环不自动续跑，§6.8）。
    resumeRoomsOnStartup()
    // 情景记忆衰减扫描：仅在库已存在时执行，把久未访问的记忆降级状态（机制 4）。best-effort。
    void Promise.resolve()
      .then(async () => {
        const { sweepDecayIfExists } = await import('../agent/memory/episodicStore')
        sweepDecayIfExists()
      })
      .catch(() => {})
  })

  
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const key = input.key?.toLowerCase()
    const wantsDevtools = key === 'f12' || (input.control && input.shift && key === 'i')
    if (!wantsDevtools) return
    // 开发模式（未打包）放开 F12 / Ctrl+Shift+I 以便调试；生产构建仍屏蔽，防止终端用户误开。
    if (app.isPackaged) {
      event.preventDefault()
      return
    }
    event.preventDefault()
    mainWindow?.webContents.toggleDevTools()
  })

  
  let stateTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleSave = (): void => {
    if (stateTimer) clearTimeout(stateTimer)
    stateTimer = setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) saveWindowState(mainWindow)
    }, 400)
  }
  mainWindow.on('resize', scheduleSave)
  mainWindow.on('move', scheduleSave)

  
  mainWindow.on('close', (e) => {
    if (allowClose) {
      if (mainWindow) saveWindowState(mainWindow)
      return
    }
    e.preventDefault()
    mainWindow?.webContents.send('app:queryClose')
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // 内置浏览器 <webview> 安全加固：剥离 preload/nodeIntegration，
  // 并把 webview 内部的弹窗（window.open / target=_blank）导航到内嵌新标签或系统浏览器。
  mainWindow.webContents.on('will-attach-webview', (_event, webPreferences) => {
    delete webPreferences.preload
    webPreferences.nodeIntegration = false
    webPreferences.contextIsolation = true
  })
  mainWindow.webContents.on('did-attach-webview', (_event, wc) => {
    wc.setWindowOpenHandler((details) => {
      mainWindow?.webContents.send('browser:openUrl', details.url)
      return { action: 'deny' }
    })
  })

  
  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (rendererUrl) {
    mainWindow.loadURL(rendererUrl)
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

}

// 供其他主进程模块（如接管控制器）访问主窗口引用。
export function getMainWindow(): BrowserWindow | null {
  return mainWindow
}

// 安装更新前放行窗口关闭：否则 close 拦截会挡住 quitAndInstall 触发的退出，导致装不上。
export function allowAppCloseForUpdate(): void {
  allowClose = true
}

// 把主窗口收进托盘（隐藏但不退出）。接管模式进入时调用，复用微信「最小化到托盘」逻辑。
export function hideMainWindowToTray(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  ensureTray({
    getWindow: () => mainWindow,
    iconPath: resolveAppIconPath(),
    quit: () => {
      allowClose = true
      mainWindow?.close()
    }
  })
  mainWindow.hide()
}

// 从托盘恢复主窗口（显示并聚焦）。接管模式结束时调用。
export function restoreMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

// 单实例锁：保证同一时间只有一个 codelf 在运行。
// 抢锁失败说明已有实例在跑，弹窗提示后立即退出当前进程。
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  dialog.showErrorBox(APP_NAME, `${APP_NAME} 已在运行中，请勿重复运行。`)
  app.quit()
} else {
  // 已存在实例时，新启动会触发此事件：把已有窗口唤到前台，避免“看起来没反应”。
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      if (!mainWindow.isVisible()) mainWindow.show()
      mainWindow.focus()
    }
  })
  bootstrap()
}

function bootstrap(): void {
app.whenReady().then(() => {
  migrateUserDataDir()

  protocol.handle(BROWSER_PREVIEW_SCHEME, async (request) => {
    const id = decodeURIComponent(request.url.slice(`${BROWSER_PREVIEW_SCHEME}://`.length))
    const preview = await readBrowserPreview(id)
    if (!preview) return new Response('Not found', { status: 404 })
    return new Response(new Uint8Array(preview.data), { headers: { 'Content-Type': preview.mime } })
  })

  protocol.handle(ARTIFACT_FILE_SCHEME, async (request) => {
    const file = await readArtifactFile(request.url)
    if (!file) return new Response('Not found', { status: 404 })
    return new Response(new Uint8Array(file.data), { headers: { 'Content-Type': file.mime } })
  })

  initLogging()

  
  ipcMain.on('app:confirmClose', () => {
    allowClose = true
    mainWindow?.close()
  })

  // 微信连接时用户选择「最小化到托盘」：隐藏窗口（不退出），保证后台继续收消息。
  ipcMain.on('app:minimizeToTray', () => {
    hideMainWindowToTray()
  })

  registerFileIpc()
  registerTerminalIpc()
  registerInlineRunIpc()
  registerAgentModule()
  registerLspIpc()
  registerWatcherIpc()
  registerSearchIpc()
  registerSemanticIpc()
  registerKnowledgeIpc()
  registerGitIpc()
  registerPythonIpc()
  registerEnvIpc()
  registerWindowIpc()
  registerAppIpc()
  registerChannelsIpc()
  registerScheduleIpc()
  registerRoomIpc()
  registerTakeoverIpc()

  initUpdater()
  buildAppMenu()
  createWindow()

  // 通讯通道（微信）：按配置自动启动长轮询（已启用且已登录时）。
  void initChannels()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', (e) => {
  if (isQuitting) return
  e.preventDefault()
  isQuitting = true
  destroyTray()
  // 先杀后台终端任务与前台 headless 命令的进程组：不等 cleanupRendererBoundResources 的异步链，
  // 避免用户在等待期间强杀进程而留下孤儿进程（issue #9）。
  try {
    resetBackgroundTerminalTasks()
    resetHeadlessRuns()
  } catch {
    
  }
  void cleanupRendererBoundResources().finally(() => {
    void import('../services/roomStore').then((m) => m.flushCursorPersist()).catch(() => {})
    void import('../channels/manager').then((m) => m.getChannelManager().stopAll()).catch(() => {})
    void import('../services/semantic/embedService').then((m) => m.shutdownEmbedWorker()).catch(() => {})
    void import('../services/knowledge/embedService').then((m) => m.shutdownKnowledgeEmbedWorker()).catch(() => {})
    void import('../services/knowledge/store').then((m) => m.closeStore()).catch(() => {})
    void import('../services/desktopDriver/cuaClient').then((m) => m.shutdownCuaDriver()).catch(() => {})
    app.quit()
  })
})

// 非正常退出兜底：before-quit 不会在 process.exit()、未捕获异常导致退出等路径上全部跑到，
// 这里补最后一道同步清理（只能同步，且 SIGKILL 时不会执行 —— 那种情况靠进程组隔离）。
process.on('exit', () => {
  try {
    resetBackgroundTerminalTasks()
    resetHeadlessRuns()
  } catch {
    
  }
})

// POSIX：SIGTERM/SIGINT 默认会让进程直接结束，before-quit 与它后面的异步清理链都不会执行。
// 子进程自成进程组（DETACHED_GROUP），也不会跟着这个信号连带退出，所以先走 process.exit()
// 让上面的 exit 钩子同步回收一遍再退。SIGKILL 依然拦不住 —— 那种只能靠进程组隔离兜底。
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => process.exit(sig === 'SIGINT' ? 130 : 143))
}
}
