import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { spawnSync } from 'child_process'
import { existsSync } from 'fs'
import { join } from 'path'
import { APP_VERSION, MCP_CLIENT_NAME } from '@shared/appConfig'

// 桌面后端：cua-driver（trycua/cua 的后台 computer-use 驱动，MIT）。
// 通过它自己的 MCP stdio 入口常驻一个子进程；一次 spawn，之后每次工具调用都是
// 本机 JSON-RPC 往返（毫秒级），比每次起 powershell / 每次 spawn CLI 都省得多。

export interface CuaImage {
  dataUrl: string
  base64: string
  mimeType: string
}

export interface CuaCallResult {
  isError: boolean
  text: string
  structured: Record<string, unknown> | undefined
  images: CuaImage[]
}

function exeName(): string {
  return process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver'
}

let cachedExePath: string | null | undefined

// 找 cua-driver 可执行文件：环境变量 → 打包后 resourcesPath → 开发时项目 resources → 官方安装目录 → PATH。
export function resolveCuaDriverPath(): string | null {
  if (cachedExePath !== undefined) return cachedExePath
  const exe = exeName()
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const platformDir = `${process.platform}-${arch}`
  const candidates: string[] = []
  if (process.env.CUA_DRIVER_PATH) candidates.push(process.env.CUA_DRIVER_PATH)
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    candidates.push(join(resourcesPath, 'cua-driver', exe))
    candidates.push(join(resourcesPath, 'cua-driver', platformDir, exe))
  }
  // 编译后 __dirname 是 out/main（往上两级到项目根）；源码直接跑时是 electron/services/desktopDriver。
  candidates.push(join(__dirname, '..', '..', 'resources', 'cua-driver', platformDir, exe))
  candidates.push(join(__dirname, '..', '..', '..', '..', 'resources', 'cua-driver', platformDir, exe))
  candidates.push(join(process.cwd(), 'resources', 'cua-driver', platformDir, exe))
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'trycua', 'cua-driver-rs', 'bin', exe))
  }
  for (const c of candidates) {
    if (c && existsSync(c)) {
      cachedExePath = c
      return c
    }
  }
  // PATH 兜底（where / which）
  try {
    const probe = process.platform === 'win32'
      ? spawnSync('where', [exe], { encoding: 'utf8', windowsHide: true })
      : spawnSync('which', [exe], { encoding: 'utf8' })
    const hit = probe.status === 0 ? probe.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) : undefined
    if (hit && existsSync(hit)) {
      cachedExePath = hit
      return hit
    }
  } catch {
    /* ignore */
  }
  cachedExePath = null
  return null
}

export function isCuaDriverAvailable(): boolean {
  return resolveCuaDriverPath() !== null
}

export class CuaDriverUnavailableError extends Error {
  constructor() {
    super('内置桌面驱动 cua-driver 不可用（未找到可执行文件）。')
    this.name = 'CuaDriverUnavailableError'
  }
}

interface CuaConnection {
  client: Client
  childPid: number | undefined
}

let connection: Promise<CuaConnection> | null = null

async function createConnection(exe: string): Promise<CuaConnection> {
  const transport = new StdioClientTransport({
    command: exe,
    // --no-overlay：codelf 已有自己的接管 HUD，不再额外在桌面画一个 agent 光标窗口。
    args: ['mcp', '--no-overlay'],
    env: {
      ...getDefaultEnvironment(),
      // cua-driver 默认开启匿名遥测；桌面驱动在我们这边跑时默认关掉。
      CUA_DRIVER_RS_TELEMETRY_ENABLED: '0'
    },
    stderr: 'pipe'
  })
  const client = new Client({ name: MCP_CLIENT_NAME, version: APP_VERSION })
  // stderr 必须持续消费，否则管道写满会把驱动子进程卡死。
  transport.stderr?.on('data', (chunk: Buffer) => {
    if (process.env.CODELF_DEBUG_CUA_DRIVER) process.stderr.write(`[cua-driver] ${chunk.toString()}`)
  })
  await client.connect(transport)
  const conn: CuaConnection = { client, childPid: transport.pid ?? undefined }
  process.once('exit', () => {
    try {
      void client.close()
    } catch {
      /* ignore */
    }
  })
  return conn
}

function getConnection(): Promise<CuaConnection> {
  if (connection) return connection
  const exe = resolveCuaDriverPath()
  if (!exe) return Promise.reject(new CuaDriverUnavailableError())
  connection = createConnection(exe).catch((e) => {
    connection = null
    throw e
  })
  return connection
}

function normalizeResult(res: {
  isError?: boolean
  content?: unknown
  structuredContent?: unknown
}): CuaCallResult {
  const content = Array.isArray(res.content) ? (res.content as Array<Record<string, unknown>>) : []
  const texts: string[] = []
  const images: CuaImage[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
    else if (block.type === 'image' && typeof block.data === 'string' && block.data) {
      const mimeType = typeof block.mimeType === 'string' && block.mimeType ? block.mimeType : 'image/png'
      images.push({ base64: block.data, mimeType, dataUrl: `data:${mimeType};base64,${block.data}` })
    }
  }
  return {
    isError: res.isError === true,
    text: texts.join('\n').trim(),
    structured: (res.structuredContent as Record<string, unknown> | undefined) ?? undefined,
    images
  }
}

export async function callCuaTool(tool: string, args: Record<string, unknown>): Promise<CuaCallResult> {
  const conn = await getConnection()
  try {
    const res = await conn.client.callTool({ name: tool, arguments: args })
    return normalizeResult(res as never)
  } catch (e) {
    // 连接可能已断（驱动进程崩溃 / 被关闭）：重置，下次调用重连。
    connection = null
    try {
      await conn.client.close()
    } catch {
      /* ignore */
    }
    throw e
  }
}

// codelf 退出时关掉 cua-driver 子进程（避免留下孤儿进程）。
export async function shutdownCuaDriver(): Promise<void> {
  const conn = connection
  connection = null
  if (!conn) return
  try {
    const { client } = await conn
    await client.close()
  } catch {
    /* ignore */
  }
}
