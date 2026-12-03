/**
 * probe.ts — 直连 ComfyUI 的 REST 探测，不经 comfyui-skill CLI。
 *
 * 为什么单独一条路：CLI 自己有配置文件记 ComfyUI 位置，与插件 config 是**两个真源**。
 * 2026-12-03 ComfyUI 从 `D:\桌面\ComfyUI` 搬到 `E:\alice\comfyui` 时，插件 config 改了而
 * CLI 侧未动——两边都「能跑」，却指向不同目录，这是典型的静默漂移：报出来的 status 无法
 * 证明它探的是哪一份。状态只需要端口，直连即可，CLI 留给真正需要它的功能（工作流发现/提交）。
 */

/** 一次探测的结果，字段与工具的 status/stats 输出对齐。 */
export interface ProbeResult {
  online: boolean
  url: string
  status: any
  stats: any
  error?: string
}

/** AMB（Anomalous Model Browser）MCP 端点的探测结果。 */
export interface AmbProbeResult {
  online: boolean
  error?: string
}

/**
 * 探 AMB 的 MCP 端点 `POST /anomalous/mcp`（MCP initialize）。
 *
 * 为什么本插件要管这件事：AMB 跑在 ComfyUI 进程里，所以它能报告「ComfyUI 死了」——
 * 但它报不了「我自己死了」。那个必须由门外的人来看，否则症状是「一切看起来正常，
 * 只是 AI 的工具全没了」。
 *
 * 判据是 HTTP 200：initialize 是 MCP 的第一跳，能应答就说明服务端路由与协议都活着
 * （`plugin_mcp_check` 报 active 只证明 DSH 的配置层，不证明对面在应答——2026-12-03 踩过）。
 */
export async function probeAmb(port: number, timeoutMs = 6000): Promise<AmbProbeResult> {
  const url = 'http://127.0.0.1:' + port + '/anomalous/mcp'
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'dsh-comfyui-probe', version: '0.2.0' },
        },
      }),
      signal: ctrl.signal,
    })
    if (!res.ok) return { online: false, error: 'HTTP ' + res.status }
    return { online: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { online: false, error: message.slice(0, 160) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 探 `GET /system_stats` 判定在线，可选带回资源读数。
 *
 * 判据是「HTTP 200 且 body 可解析为 JSON」——只看端口通不够：ComfyUI 在加载插件期间会先占端口
 * 再接受请求，那时 system_stats 仍不可用。`withStats=false` 时只验证连通，不返回 stats。
 */
/** 队列深度快照。`/queue` 在 0.42 返回的是**计数**（不是数组），两种形状都要认。 */
export interface QueueSnapshot {
  running: number
  pending: number
}

/**
 * 读 `/queue` 的深度。
 *
 * 为什么本插件要报这个：AMB 的 `run_status` 只说「**你的**任务排在前面还有几个」，
 * 它不看全局——别的客户端（浏览器里手点的、脚本提交的）排着队时它不会提。
 * 出图前要知道「现在插进去要等多久」，这需要全局视角（2026-12-03 实测：0.42 的字段是数字）。
 */
export async function probeQueue(port: number, timeoutMs = 5000): Promise<QueueSnapshot | null> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/queue', { signal: ctrl.signal })
    if (!res.ok) return null
    const body = (await res.json()) as Record<string, unknown>
    const depth = (v: unknown): number => {
      if (Array.isArray(v)) return v.length
      if (typeof v === 'number') return v
      return 0
    }
    return { running: depth(body.queue_running), pending: depth(body.queue_pending) }
  } catch {
    // 队列读不到不影响在线判定——status 的其它字段仍有意义，调用方按 null 处理
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** 一张显卡的显存读数（GB，一位小数）。 */
export interface VramReading {
  device: string
  totalGb: number
  freeGb: number
}

const toGb = (bytes: unknown): number | null =>
  typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? Math.round((bytes / 1024 / 1024 / 1024) * 10) / 10 : null

/**
 * 从 `/system_stats` 的 `devices` 里取显存。
 *
 * 为什么必须报它：出图前唯一真正会卡住的资源是显存，而 AMB 的 52 个工具里没有一处暴露
 * `vram_free`——`run_status` 只在**失败之后**说失败。2026-12-03 实测本机：total 11.9 GB、
 * free 只有 5.5 GB（torch 只占 64 MB，其余是别的程序占的），这个数不看见就会误判「能跑」。
 *
 * 取第 0 张卡（ComfyUI 默认设备）；没有 devices 字段（纯 CPU 后端）时返回 null，不编数。
 */
export function vramOf(stats: any): VramReading | null {
  const devices = stats?.devices
  if (!Array.isArray(devices) || devices.length === 0) return null
  const first = devices[0] as Record<string, unknown>
  const total = toGb(first.vram_total)
  const free = toGb(first.vram_free)
  if (total === null || free === null) return null
  const name = typeof first.name === 'string' ? first.name : ''
  return { device: name, totalGb: total, freeGb: free }
}

export async function probeComfy(port: number, withStats: boolean, timeoutMs = 8000): Promise<ProbeResult> {
  const url = 'http://127.0.0.1:' + port
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url + '/system_stats', { signal: ctrl.signal })
    if (!res.ok) {
      return { online: false, url, status: { status: 'offline', http_status: res.status }, stats: null, error: 'system_stats 返回 ' + res.status }
    }
    const stats = await res.json()
    // probed_via 是**只有直连实现才会给**的字段：插件模块重载是否生效，靠它自证，
    // 不靠 mtime（产物是新的 ≠ 进程加载了新的）。
    return { online: true, url, status: { status: 'online', server_id: 'local', url, probed_via: 'direct-http' }, stats: withStats ? stats : null }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { online: false, url, status: { status: 'offline' }, stats: null, error: message.slice(0, 200) }
  } finally {
    clearTimeout(timer)
  }
}
