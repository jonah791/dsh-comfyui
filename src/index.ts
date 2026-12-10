/**
 * dsh-comfyui v0.2.0 —— **AMB 的辅助插件**（2026-12-03 爆改）
 *
 * 定位变更依据：主人原话「仅作为amb的辅助插件存在」。
 * Anomalous Model Browser（AMB）跑在 ComfyUI 进程里，52 个工具 + 21 个手册主题，
 * 出图 / 画布 / 模型库 / 图库 / 工作流 / 提示词 / 队列 / 存档 / 任务单 全都有。
 * 本插件再提供一份只会造**第二真源**——2026-12-03 之前它有 15 个工具，其中 13 个是这种。
 *
 * 砍掉的 13 个（都有 AMB 对应物，留一个都不该留）：
 *   comfy_anima / comfy_free / comfy_logs / comfy_models / comfy_nodes / comfy_queue
 *   comfy_run / comfy_submit / comfy_task / comfy_templates / comfy_upload / comfy_workflows
 *   （comfy_free 释放显存的场景，AMB 侧重启/换图时 ComfyUI 自己会管；真缺再加。）
 *
 * 只保留两件 AMB **结构上做不到**的事：
 *   1. comfy_status —— ComfyUI 进程没起时 AMB 也不存在。谁来判断「该不该起」？只有 DSH 侧。
 *   2. comfy_server —— start / stop / restart。同一个理由：进程都没了，AMB 没法叫醒自己。
 *
 * 顺带把「AMB 自己挂了但 ComfyUI 还活着」也纳进 status —— 这是本插件存在的第二个理由：
 * 出问题时要有人在门外看，不能指望屋里的人报告「我不在」。
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent' // Context.agents 的类型 merge
import type {} from '@deepseek-ai/dsh-session' // Session 类型 merge
import z from '@deepseek-ai/schemastery'
import { spawn } from 'node:child_process'
import { existsSync, openSync, closeSync, readFileSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { probeComfy, probeAmb, probeQueue, vramOf } from './probe.js'
import { pyvenvCfgPath, parsePyvenvHome, basePythonPath } from './venv.js'
import { fetchSituation, decideRemind, reminderText, answerReminderText } from './amb.js'

/**
 * 注册本插件自己的消息来源 kind。
 *
 * `MessageSourceMap` 是**合并可扩展**的联合类型——`dsh-llm` 的注释写得很明确：
 * 「each producer declares its own `kind` in its own module; there is no shared catch-all
 * `plugin` kind」。所以这里不是绕过类型检查，而是走它设计好的扩展点。
 *
 * 为什么必须是自己的 kind 而不是借用 `'tool'`：`lastRealUserAt` 按 `source.kind === 'user'`
 * 筛真实用户输入——只要不是 `'user'` 就不会把会话排到最前。但**语义**上也不能乱借：
 * 借 `'tool'` 会让 UI 与下游把它当成工具调用的产物。
 */
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-comfyui-amb': { kind: 'dsh-comfyui-amb' }
  }
}

export const name = 'agent-comfyui'
// 必须声明 inject：cordis 的 `ctx.tools` 不 inject 就取不到（2026-12-03 爆改时漏了这一行，
// 症状是 web 起来了但插件注册失败——日志写 `cannot get property "tools" without inject`，
// 而工具面只是「没有 comfy_*」，安静得像没装过。旧版一直有这个声明，我重写时丢了。）
export const inject = ['tools'] as const

/** 插件配置。只留启停与消息转达真正要用的字段；CLI 那套（workspaceDir / comfyuiBin）随工具一起删了。 */
export interface Config {
  /** ComfyUI 根目录（`main.py` 所在） */
  comfyuiDir: string
  /** ComfyUI venv 的 python.exe */
  comfyuiPython: string
  /** HTTP 端口，也是 AMB MCP 的端口 */
  comfyuiPort: number
  /** 孤儿化启动器（切断父链，web 重启不连带杀掉 ComfyUI）；空串 = 直接 spawn */
  spawnDetachedPath: string
  /**
   * 追加到 `main.py` 的额外启动参数（每条一个数组元素，不做 shell 解析）。
   *
   * 为什么需要它：插件此前把参数**硬编码**在代码里，于是它和用户的
   * `启动_ComfyUI.bat` 成了两个真源——用插件起服务时 bat 里的参数完全不生效，
   * 表现为「我改了启动器，重启后行为没变」（2026-12-08 实测：加了
   * `--enable-cors-header` 但进程命令行里没有，CORS 预检仍 403）。
   *
   * 修法不是把参数再写一份到代码里，而是**让调用方能追加**：约定 bat 仍是你手动起服务时的
   * 唯一真源，本节只负责补上插件路径需要的差异（缺什么补什么，不重写已有参数）。
   */
  extraArgs: string[]
  /**
   * 轮询间隔（ms）。**默认 0 = 关闭**。
   *
   * 为什么默认关：AMB 按 User-Agent 区分 AI 客户端并各给一套任务空间（2026-12-03 实测：
   * `UA=node` / `UA=curl` / DSH 的 MCP 客户端各拿到不同 `task.id`，四次稳定复现）。
   * 本插件的裸 fetch 是**第二个客户端**，不带 `ambTaskId` 时读到的永远是它自己那个空任务
   * ——「提醒」会安静地什么也不做，却让人以为机制在工作。那比没有更糟。
   *
   * 默认关掉不是放弃，是**不假装**：真要开，必须同时给 `ambTaskId`。
   */
  ambPollMs: number
  /** 提醒投到哪个会话；空串 = 自动选「最近有真实用户输入的顶层会话」 */
  ambTargetSession: string
  /**
   * 要读的 AMB 任务 id（形如 `1796287252_fdeb4ad3`），空串 = 不轮询。
   *
   * 从哪拿：宿主的 MCP 客户端（就是调用 `mcp__amb__*` 工具那条路）返回的 `task.id`
   * 才是他的任务。把它填进来，插件才读得到东西。
   * ⚠ 任务 id 会随新任务变——变了之后插件读不到，表现为 `get_situation` 返回的 `task.id`
   * 与这里不一致（插件据此只告警一次，不会刷屏）。
   */
  ambTaskId: string
}

export const Config: z<Config> = z.object({
  comfyuiDir: z.string().default('E:/alice/comfyui'),
  comfyuiPython: z.string().default('E:/alice/comfyui/.venv/Scripts/python.exe'),
  comfyuiPort: z.number().default(8300),
  spawnDetachedPath: z.string().default('E:/alice/self-plugins/dsh-agent-nodeforge/scripts/spawn-detached.mjs'),
  extraArgs: z.array(z.string()).default([]),
  ambPollMs: z.number().default(0),
  ambTargetSession: z.string().default(''),
  ambTaskId: z.string().default(''),
})

/** Cordis 注入的 logger（与旧版同一形状）。 */
interface Logger {
  info(msg: string): void
  warn(msg: string): void
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 取 python 版本行；失败带原因（找不到 / 不可执行 / 报错）。 */
function pythonVersion(pythonPath: string, timeoutMs = 10000): Promise<{ ok: boolean; version: string; reason?: string }> {
  return new Promise((resolve) => {
    if (!existsSync(pythonPath)) {
      resolve({ ok: false, version: '', reason: 'python 不存在: ' + pythonPath })
      return
    }
    const child = spawn(pythonPath, ['--version'], { windowsHide: true })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 忽略 */ }
      resolve({ ok: false, version: '', reason: 'python --version 超时 ' + timeoutMs + 'ms' })
    }, timeoutMs)
    child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8') })
    child.stderr.on('data', (d: Buffer) => { err += d.toString('utf8') })
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      resolve({ ok: false, version: '', reason: 'python 不可执行: ' + (e.code ?? e.message) })
    })
    child.on('close', () => {
      clearTimeout(timer)
      const text = (out + ' ' + err).trim()
      resolve({ ok: true, version: text.slice(0, 120) })
    })
  })
}

/** 读 `pyvenv.cfg` 判断 venv 是否断裂（home 指向的 base 解释器不见了）。 */
function venvBrokenInfo(pythonPath: string): { cfgPath: string; broken: boolean; home: string } {
  const cfgPath = pyvenvCfgPath(pythonPath)
  if (!existsSync(cfgPath)) return { cfgPath, broken: false, home: '' }
  let text = ''
  try { text = readFileSync(cfgPath, 'utf8') } catch { return { cfgPath, broken: false, home: '' } }
  const home = parsePyvenvHome(text)
  if (home === null) return { cfgPath, broken: false, home: '' }
  if (home === '') return { cfgPath, broken: true, home: '' }
  return { cfgPath, broken: !existsSync(basePythonPath(home)), home }
}

/**
 * python 环境预检：存在 → venv 断裂则自愈（把 `home` 重指向当前可执行的 base 解释器）→ 探活。
 *
 * 为什么要自愈：2026-09-14 与 2026-11 各出现过一次 pyvenv.cfg 的 home 指向已删除的
 * 旧 base python，症状是 `comfy_start` 干等 120 秒然后静默失败。报「python 不存在」
 * 对用户没用——他不知道该改哪个文件。
 */
async function checkPythonEnv(pythonPath: string, logger: Logger): Promise<{ ok: boolean; pythonPath: string; reason?: string; repaired?: boolean }> {
  if (!existsSync(pythonPath)) {
    return { ok: false, pythonPath, reason: 'python 不存在: ' + pythonPath + '（plugin_configure dsh-comfyui 可改 comfyuiPython）' }
  }
  const info = venvBrokenInfo(pythonPath)
  let repaired = false
  if (info.broken) {
    // 找当前系统 python 作为修复目标；找不到就不动文件，如实报错
    const candidates = ['python', 'python3']
    for (const bin of candidates) {
      const probe = await pythonVersion(bin, 8000)
      if (probe.ok) {
        try {
          const text = readFileSync(info.cfgPath, 'utf8').replace(/^home\s*=.*$/m, 'home = ' + bin)
          // 用 append + 重写的方式保持原有其他键（不新增 BOM、不加 CRLF）
          const { writeFileSync } = await import('node:fs')
          writeFileSync(info.cfgPath, text, 'utf8')
          repaired = true
          logger.info('venv 已修复：pyvenv.cfg home 重指向 ' + bin)
        } catch (e) {
          return { ok: false, pythonPath, reason: 'venv 断裂（home=' + info.home + ' 不存在）且写回 pyvenv.cfg 失败: ' + String(e) }
        }
        break
      }
    }
    if (!repaired) {
      return { ok: false, pythonPath, reason: 'venv 断裂：pyvenv.cfg 的 home（' + info.home + '）指向的解释器不存在，且找不到可用的 python 来修复' }
    }
  }
  const v = await pythonVersion(pythonPath)
  if (!v.ok) {
    return { ok: false, pythonPath, reason: v.reason ?? 'python 不可执行' }
  }
  return { ok: true, pythonPath, ...(repaired ? { repaired: true } : {}) }
}

/** 按端口找 LISTENING 的 PID（netstat 解析；找不到返回 undefined）。 */
function findListeningPid(port: number): Promise<number | undefined> {
  return new Promise((resolve) => {
    const child = spawn('netstat', ['-ano'], { windowsHide: true })
    let out = ''
    child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8') })
    child.on('error', () => resolve(undefined))
    child.on('close', () => {
      const portStr = ':' + String(port)
      const line = out.split(/\r?\n/).find((l) => {
        const parts = l.trim().split(/\s+/)
        return parts.length >= 5 && parts[1] !== undefined && parts[1].endsWith(portStr) && (parts[3] === 'LISTENING' || parts[3] === 'LISTEN')
      })
      if (line === undefined) { resolve(undefined); return }
      const n = parseInt(line.trim().split(/\s+/).pop() ?? '', 10)
      resolve(Number.isFinite(n) && n > 0 ? n : undefined)
    })
  })
}

/**
 * taskkill 一棵进程树。
 *
 * 必须 `/T`：venv 的 `python.exe` 在 Windows 上可能只是 shim，真服务是它 spawn 的子进程
 * （2026-12-03 实测：pid 30340 起完就去睡，真正监听 8300 的是子进程 15064）。
 * 只杀 shim 会留下孤儿占着端口，下一次 start 立刻失败。
 */
function killTree(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true })
    let err = ''
    child.stderr.on('data', (d: Buffer) => { err += d.toString('utf8') })
    child.on('error', () => resolve(false))
    child.on('close', (code) => { resolve(code === 0 || err.toLowerCase().includes('success')) })
  })
}

/** 停服务并等端口释放；返回是否停干净。 */
async function stopServer(config: Config, logger: Logger): Promise<{ ok: boolean; pid?: number; error?: string }> {
  const pid = await findListeningPid(config.comfyuiPort)
  if (pid === undefined) {
    return { ok: true } // 本来就没在跑，算成功（幂等）
  }
  logger.info('停止 ComfyUI：taskkill /T /F /PID ' + pid)
  const killed = await killTree(pid)
  if (!killed) {
    return { ok: false, pid, error: 'taskkill 失败（pid=' + pid + '）——可能需要管理员权限' }
  }
  for (let i = 0; i < 60; i += 1) {
    await sleep(250)
    const still = await findListeningPid(config.comfyuiPort)
    if (still === undefined) return { ok: true, pid }
  }
  return { ok: false, pid, error: '端口 ' + config.comfyuiPort + ' 在 15 秒内未释放（可能有残留进程）' }
}

/** 起服务并等 API 真就绪（不是等端口，端口开了不代表节点加载完）。 */
async function startServer(config: Config, logger: Logger): Promise<{ ok: boolean; pid?: number; url?: string; error?: string; note?: string }> {
  const pre = await probeComfy(config.comfyuiPort, false, 8000)
  if (pre.online) {
    return { ok: true, url: pre.url, note: '本来就在跑，没有重复启动' }
  }
  const env = await checkPythonEnv(config.comfyuiPython, logger)
  if (!env.ok) {
    return { ok: false, error: 'ComfyUI python 环境异常：' + (env.reason ?? '未知') }
  }
  const logPath = join(config.comfyuiDir, '.dsh-comfyui-startup.log')
  let logFd: number | undefined
  try { logFd = openSync(logPath, 'a') } catch { /* 日志打不开不阻塞启动 */ }

  let pid: number | undefined
  try {
    // -u 无缓冲：排障时 tail 日志不滞后
    const pyArgs = [
      '-u', 'main.py', '--listen', '127.0.0.1', '--port', String(config.comfyuiPort),
      '--enable-manager', '--preview-method', 'auto',
      ...config.extraArgs,
    ]
    // 孤儿化（2026-10-28 修，别删）：直接 spawn + detached:true 在 Windows 上**不等于**孤儿化。
    // 守护重启 web 用 taskkill /T 沿 ParentProcessId 链遍历 ⇒ 直接子进程被连带杀掉。
    // 经一个 150ms 后自灭的中间层转手，父链就断了。
    const useLauncher = config.spawnDetachedPath !== '' && existsSync(config.spawnDetachedPath)
    const child = useLauncher
      ? spawn(process.execPath, [config.spawnDetachedPath, logPath, '--', env.pythonPath, ...pyArgs], {
        cwd: config.comfyuiDir, detached: true, stdio: 'ignore', windowsHide: true,
      })
      : spawn(env.pythonPath, pyArgs, {
        cwd: config.comfyuiDir, detached: true,
        stdio: logFd !== undefined ? ['ignore', logFd, logFd] : 'ignore',
        windowsHide: true,
      })
    if (!useLauncher && config.spawnDetachedPath !== '') {
      logger.warn('spawn-detached 启动器不存在，回退直接 spawn（web 重启会连带杀掉 ComfyUI）：' + config.spawnDetachedPath)
    }
    child.unref()
    // 走启动器时 child.pid 是启动器的（它马上自灭）⇒ 不当作 ComfyUI 的 pid 报出去
    pid = useLauncher ? undefined : child.pid
    if (logFd !== undefined) { try { closeSync(logFd) } catch { /* 忽略 */ } logFd = undefined }
    child.on('error', (e: NodeJS.ErrnoException) => { logger.warn('comfy start spawn error: ' + (e.code ?? e.message)) })
  } catch (err) {
    if (logFd !== undefined) { try { closeSync(logFd) } catch { /* 忽略 */ } }
    return { ok: false, error: '无法启动 ComfyUI 进程：' + String(err) }
  }

  // 等「API 真就绪」而不是「端口通」：端口先占、节点后加载，早报就绪等于让人看白屏。
  // 上限 300s —— 冷启动实测 2–4 分钟（Manager 要 FETCH 注册表 + Defender 扫新进程）。
  for (let i = 0; i < 100; i += 1) {
    await sleep(3000)
    const st = await probeComfy(config.comfyuiPort, false, 8000)
    if (st.online) {
      return { ok: true, ...(pid !== undefined ? { pid } : {}), url: st.url, ...(env.repaired === true ? { note: 'venv 已自动修复（pyvenv.cfg home 重指向）' } : {}) }
    }
  }
  let logTail = ''
  try { logTail = readFileSync(logPath, 'utf8').slice(-800).trim() } catch { /* 无日志 */ }
  return {
    ok: false,
    ...(pid !== undefined ? { pid } : {}),
    error: '启动超时（300s 未就绪，进程未杀，可用 comfy_status 复查）。pid=' + (pid !== undefined ? String(pid) : '未取得（经孤儿化启动器转手，真 pid 需按端口反查）') + '，启动日志尾：' + (logTail || '（无日志——检查 ' + config.comfyuiDir + ' 目录权限）'),
  }
}

/** 磁盘余量（GB，一位小数）。读不到返回 undefined——不编数。 */
function diskFreeGb(dir: string): number | undefined {
  try {
    const s = statfsSync(dir)
    const freeBytes = Number(s.bavail) * Number(s.bsize)
    if (!Number.isFinite(freeBytes) || freeBytes <= 0) return undefined
    return Math.round((freeBytes / 1024 / 1024 / 1024) * 10) / 10
  } catch {
    return undefined
  }
}

/**
 * 从 `/system_stats` 的 `comfy_package_versions` 里挑出 installed ≠ required 的包。
 *
 * 为什么值得占一个字段：这类漂移**不报错**，只是某些功能悄悄缺一块。2026-12-03 实测本机
 * `comfyui-workflow-templates` installed 0.11.70 / required 0.11.96 —— 版本落后的正是
 * 「工作流模板」那一摞，而 AMB 的出图方法与会话面板都从模板取料。AMB 自己不报这件事。
 *
 * 只做机械比对（两个字符串不等），不判断「该不该升级」——那是主人的决定。
 */
function versionDrift(stats: any): string[] {
  const list = stats?.system?.comfy_package_versions
  if (!Array.isArray(list)) return []
  const drift: string[] = []
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const name = typeof item.name === 'string' ? item.name : ''
    const installed = item.installed === undefined ? '' : String(item.installed)
    const required = item.required === undefined ? '' : String(item.required)
    if (name !== '' && installed !== required) drift.push(name + ' ' + installed + ' → ' + required)
  }
  return drift
}

function gb(bytes: unknown): number | undefined {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return undefined
  return Math.round((bytes / 1024 / 1024 / 1024) * 10) / 10
}

/**
 * 会话里最后一次**真实用户**输入的时刻（无则 0）。
 *
 * 只认 `user/message` 且 `source.kind === 'user'`——**插件注入的消息不参与排序**。
 * 这条判据来自真实事故：2026-09-03 telegram 按「最后任意事件时间」选目标，结果插件自己投进去的
 * 消息让旧会话变「新」，下次又选它，形成自我强化循环。本插件自己也会投消息（AMB 提醒），
 * 所以这条对本插件不是可选项——漏了它，提醒会把投递目标一步步拉偏。
 */
function lastRealUserAt(events: unknown): number {
  const list = Array.isArray(events) ? events : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const ev = list[i]
    if (ev === null || typeof ev !== 'object') continue
    const e = ev as { type?: unknown; time?: unknown; data?: { source?: { kind?: unknown } } }
    if (e.type !== 'user/message') continue
    if (e.data?.source?.kind !== 'user') continue
    const t = typeof e.time === 'number' && Number.isFinite(e.time) ? e.time : 0
    return t
  }
  return 0
}

export function apply(ctx: Context, config: Config): void {
  // cordis 的 logger 是**工厂**：`ctx.logger(name)` 返回该命名空间的 logger。
  // 别写成 `ctx.logger` 直接当对象用——那拿到的是函数本身，`logger.info` 会 TypeError（2026-12-03 差点带着这个上线）。
  const logger = ctx.logger('dsh-comfyui') as unknown as Logger

  // ---------- comfy_status：唯一职责「它现在怎么样」 ----------
  ctx.tools.register(defineTool({
    name: 'comfy_status',
    deferLoading: true,
    description:
      '体检 ComfyUI 与 AMB：在线状态、版本、显卡与显存余量、全局队列深度、模型盘余量、包版本不一致、AMB 的 MCP 端点是否应答、端口谁在听、python 环境下次还能不能启动。出图前先看这里的 vram_free_gb——AMB 的 52 个工具没有一处暴露显存。只读；出图、画布、模型库、图库、工作流一律走 AMB 的工具，本插件不重复它们。',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          online: { type: 'boolean', required: true },
          url: { type: 'string' },
          comfy_version: { type: 'string' },
          gpu: { type: 'string' },
          vram_total_gb: { type: 'number' },
          vram_free_gb: { type: 'number' },
          ram_free_gb: { type: 'number' },
          queue_running: { type: 'number' },
          queue_pending: { type: 'number' },
          disk_free_gb: { type: 'number' },
          version_drift: { type: 'string' },
          port_listening: { type: 'boolean' },
          pid: { type: 'number' },
          amb_online: { type: 'boolean' },
          amb_error: { type: 'string' },
          amb_poll: { type: 'string' },
          python_ok: { type: 'boolean' },
          python_reason: { type: 'string' },
          hint: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => {
        const lines: string[] = []
        lines.push(v.online === true ? 'ComfyUI 在线：' + String(v.url) : 'ComfyUI 离线')
        if (v.comfy_version !== undefined) lines.push('  版本 ' + String(v.comfy_version))
        if (v.gpu !== undefined) lines.push('  显卡 ' + String(v.gpu))
        if (v.vram_free_gb !== undefined && v.vram_total_gb !== undefined) {
          lines.push('  显存空闲 ' + String(v.vram_free_gb) + ' / ' + String(v.vram_total_gb) + ' GB')
        }
        if (v.ram_free_gb !== undefined) lines.push('  内存空闲 ' + String(v.ram_free_gb) + ' GB')
        if (v.queue_running !== undefined || v.queue_pending !== undefined) {
          lines.push('  队列 运行 ' + String(v.queue_running ?? 0) + ' · 等待 ' + String(v.queue_pending ?? 0))
        }
        if (v.disk_free_gb !== undefined) lines.push('  模型盘空闲 ' + String(v.disk_free_gb) + ' GB')
        lines.push(v.amb_online === true ? '  AMB 应答正常' : '  AMB 未应答' + (v.amb_error !== undefined ? '（' + String(v.amb_error) + '）' : ''))
        if (v.amb_poll !== undefined) lines.push('  提醒 ' + String(v.amb_poll))
        if (v.pid !== undefined) lines.push('  端口由 pid ' + String(v.pid) + ' 监听')
        if (v.version_drift !== undefined) lines.push('  ⚠ 包版本不一致：' + String(v.version_drift))
        if (v.python_ok === false) lines.push('  ⚠ python 环境：' + String(v.python_reason ?? ''))
        if (v.hint !== undefined) lines.push('  → ' + String(v.hint))
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute() {
      const [comfy, amb, pid, py, queue] = await Promise.all([
        probeComfy(config.comfyuiPort, true, 6000),
        probeAmb(config.comfyuiPort, 6000),
        findListeningPid(config.comfyuiPort),
        pythonVersion(config.comfyuiPython, 6000),
        probeQueue(config.comfyuiPort, 5000),
      ])
      const sys = comfy.stats !== null && comfy.stats !== undefined ? comfy.stats.system : undefined
      const version = sys !== undefined && sys !== null && typeof sys.comfyui_version === 'string' ? sys.comfyui_version : undefined
      const ramFree = sys !== undefined && sys !== null ? gb(sys.ram_free) : undefined
      const vram = vramOf(comfy.stats)
      const drift = versionDrift(comfy.stats)
      const diskFree = diskFreeGb(config.comfyuiDir)

      // 按「先能不能跑、再看资源」的顺序各给一句可执行的话，不让人自己猜
      let hint: string | undefined
      if (!comfy.online) {
        hint = '服务没跑。comfy_server(action="start") 拉起，或双击桌面「ComfyUI 启动器.bat」。'
      } else if (!amb.online) {
        hint = 'ComfyUI 活着但 AMB 没应答——通常是 AMB 插件加载失败或版本不兼容。看日志：' + join(config.comfyuiDir, 'logs') + ' 或自定义节点的启动输出。'
      } else if (vram !== null && vram.freeGb < 2) {
        hint = '显存只剩 ' + String(vram.freeGb) + ' GB。跑图前先关掉占显存的程序（浏览器硬件加速最常是元凶），或 comfy_server(action="restart") 释放残留。'
      } else if (!py.ok) {
        hint = 'python 路径异常，现在不影响（服务已在跑），但下次 start 会失败。'
      } else if (queue !== null && queue.pending > 0) {
        hint = '队列里已有 ' + String(queue.pending) + ' 个任务在等——现在提交会排在它们后面。'
      }

      // 自证：轮询到底开没开、读的是哪个任务。2026-12-03 我曾拿「web 进程连 8300」当它在跑的
      // 证据（那其实是宿主的 MCP 客户端），据此说过一次错的「验证通过」。这个字段就是为了
      // 让下一回不必再猜——状态写在工具返回里，而不是藏在我对日志的解读里。
      let ambPoll: string
      if (config.ambPollMs <= 0) {
        ambPoll = '关闭（ambPollMs=0）'
      } else if (config.ambTaskId === '') {
        ambPoll = '关闭（缺 ambTaskId——AMB 按 UA 分任务，不给 id 只会读到插件自己那个空任务）'
      } else {
        ambPoll = '开：每 ' + String(config.ambPollMs) + 'ms 读 task ' + config.ambTaskId
      }

      return {
        online: comfy.online,
        ...(comfy.url !== '' ? { url: comfy.url } : {}),
        ...(version !== undefined ? { comfy_version: version } : {}),
        ...(vram !== null ? { gpu: vram.device, vram_total_gb: vram.totalGb, vram_free_gb: vram.freeGb } : {}),
        ...(ramFree !== undefined ? { ram_free_gb: ramFree } : {}),
        ...(queue !== null ? { queue_running: queue.running, queue_pending: queue.pending } : {}),
        ...(diskFree !== undefined ? { disk_free_gb: diskFree } : {}),
        ...(drift.length > 0 ? { version_drift: drift.join('；') } : {}),
        port_listening: pid !== undefined,
        ...(pid !== undefined ? { pid } : {}),
        amb_online: amb.online,
        ...(amb.error !== undefined ? { amb_error: amb.error } : {}),
        amb_poll: ambPoll,
        python_ok: py.ok,
        ...(py.ok ? {} : { python_reason: py.reason ?? '未知' }),
        ...(hint !== undefined ? { hint } : {}),
        ...(comfy.error !== undefined ? { error: comfy.error } : {}),
      }
    },
  }))

  // ---------- comfy_server：唯一职责「让它变成某种状态」 ----------
  ctx.tools.register(defineTool({
    name: 'comfy_server',
    deferLoading: true,
    description:
      '控制 ComfyUI 服务：action=start（后台孤儿化进程，等 API 真就绪，最长 300s）/ stop（按端口找到监听进程，taskkill /T 杀整棵树并等端口释放）/ restart（stop 后 start）。AMB 跑在这个进程里，所以它挂了只有本插件能拉起。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['start', 'stop', 'restart'],
        description: 'start=启动 / stop=停止 / restart=先停再起',
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          pid: { type: 'number' },
          url: { type: 'string' },
          note: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => {
        if (v.ok === true) {
          const parts = ['comfy_server ' + String(v.action) + ' 成功']
          if (v.url !== undefined) parts.push(String(v.url))
          if (v.pid !== undefined) parts.push('pid ' + String(v.pid))
          if (v.note !== undefined) parts.push('（' + String(v.note) + '）')
          return [{ type: 'text', text: parts.join(' · ') }]
        }
        return [{ type: 'text', text: 'comfy_server ' + String(v.action) + ' 失败：' + String(v.error ?? '').slice(0, 200) }]
      },
    },
    async execute(args: { action: 'start' | 'stop' | 'restart' }) {
      const action = args.action
      if (action === 'start') {
        const r = await startServer(config, logger)
        return { ...r, action }
      }
      if (action === 'stop') {
        const r = await stopServer(config, logger)
        return { ...r, action }
      }
      // restart
      const stopped = await stopServer(config, logger)
      if (!stopped.ok) {
        return { ok: false, action, ...(stopped.pid !== undefined ? { pid: stopped.pid } : {}), error: '停止阶段失败，未继续启动以免两个实例抢端口：' + (stopped.error ?? '') }
      }
      const started = await startServer(config, logger)
      return { ...started, action }
    },
  }))

  // ---------- AMB 消息转达 ----------
  // 意图：他在 AMB 工作台里打的字 / 点的选项，能不能自动到我这儿。
  //
  // **2026-12-03 实测结论：默认不工作，所以默认关闭（ambPollMs = 0）。**
  // AMB 按 User-Agent 区分「接入的 AI 客户端」，各给一套任务空间——`UA=node`（本插件的裸
  // fetch）、`UA=curl`、宿主 MCP 客户端（`@modelcontextprotocol/client`）三者拿到的 `task.id`
  // 互不相同，四次稳定复现。而他在界面上产生的消息只落在**宿主客户端**那个任务里。
  // 于是本插件不带 `ambTaskId` 时读到的永远是它自己那个空任务：提醒会安静地什么也不做，
  // 却让人以为机制在工作——那比没有更糟（2026-12-03 我就据此说过一次错的「验证通过」）。
  //
  // 要真开：同时给 `ambPollMs > 0` 和 `ambTaskId`（后者从 `mcp__amb__*` 工具返回的 task.id 取）。
  // 任务 id 变了插件会读不到，表现为 `get_situation` 回的不是请求的那个 id ⇒ 只告警一次。
  if (config.ambPollMs > 0 && config.ambTaskId !== '') {
    let baseline: string | undefined
    let inFlight = false
    let warnedDrift = false

    const pickSession = (): string | undefined => {
      if (config.ambTargetSession !== '') return config.ambTargetSession
      const sessions = ((): readonly Record<string, unknown>[] => {
        try {
          const list = ctx.sessions.list() as unknown
          return Array.isArray(list) ? (list as Record<string, unknown>[]) : []
        } catch {
          // 严格代理下未声明服务可能抛错；这一轮当作没有会话，下一轮再试
          return []
        }
      })()
      const ranked = sessions
        .filter((s) => s !== null && typeof s === 'object' && s.delegationDepth === 0)
        .map((s) => ({ id: String(s.id), at: lastRealUserAt(s.events) }))
        .sort((a, b) => b.at - a.at)
      return ranked.length > 0 ? ranked[0]!.id : undefined
    }

    const tick = async (): Promise<void> => {
      if (inFlight) return // 上一轮还没回来（ComfyUI 卡住时）就跳过，不叠请求
      inFlight = true
      try {
        const situation = await fetchSituation(config.comfyuiPort, 6000, config.ambTaskId)
        if (situation === undefined) return // 读不到是正常状态：服务没起 / 他还没用过 AMB
        // 失效检测：AMB 对无效的 task id **不报错**，而是回退到另一个任务（2026-12-03 实测）。
        // 于是「读到了」不等于「读对了」——必须比对返回的 id。只告警一次：每 20 秒刷同一行
        // 会把日志变成噪音，而「闸一直红就没人看」正是我自己写过的教训。
        if (situation.taskId !== undefined && situation.taskId !== config.ambTaskId) {
          if (!warnedDrift) {
            warnedDrift = true
            logger.warn('AMB 任务 id 已失效：配的是 ' + config.ambTaskId + '，实际回到 ' + situation.taskId + '。轮询已停，请把新的 task.id 填进 ambTaskId。')
          }
          return
        }
        const decision = decideRemind(situation, baseline)
        baseline = decision.baseline
        if (!decision.remind) return

        // 两种来源要分开渲染：他打的字可以再读一次，他点的选项读过就被 AMB 消费掉了——
        // 抓不住就真的丢了（2026-12-03 实测：他点了「存搭配」，而我只看 asked.id，什么都没收到）
        const text = decision.kind === 'answer'
          ? answerReminderText(decision.answers, situation.taskTitle)
          : reminderText(decision.asked, situation.taskTitle)
        const brief = text.slice(0, 120)

        const sid = pickSession()
        if (sid === undefined) {
          logger.warn('AMB 有新动静但找不到可投递的顶层会话：' + brief)
          return
        }
        const agent = ((): ReturnType<typeof ctx.agents.get> | undefined => {
          try {
            return ctx.agents.get(sid as never)
          } catch {
            return undefined
          }
        })()
        if (agent === undefined) {
          logger.warn('AMB 有新动静但会话 ' + sid + ' 拿不到 agent：' + brief)
          return
        }
        agent.steer(createUserMessage({
          content: [{ type: 'text', text }],
          // 这个 source 不是装饰：它让这条消息**不被当成真实用户输入**，
          // 于是 lastRealUserAt 不会因为它把会话排到最前（否则提醒会自己把投递目标拉偏）
          source: { kind: 'dsh-comfyui-amb' },
        }))
        logger.info('AMB ' + (decision.kind === 'answer' ? '选项' : '消息') + '已转达到会话 ' + sid + '（' + String(text.length) + ' 字）')
      } catch (e) {
        // 定时器回调里逃逸的异常会杀死宿主 web 进程（dsh-agent-cluster 2026-09-14 真实事故：
        // 消息到达 1 秒后进程消失，轨迹里连一条错误都没留下）。这里必须全吞并留痕。
        logger.warn('AMB 轮询异常（已吞掉，避免杀宿主）：' + String(e))
      } finally {
        inFlight = false
      }
    }

    const timer = setInterval(() => { void tick() }, Math.max(2000, config.ambPollMs))
    // 热重载 / 卸载时清掉，否则留下一个指向旧闭包的定时器继续投递
    const on = (ctx as unknown as { on?: (event: string, fn: () => void) => void }).on
    if (typeof on === 'function') {
      on.call(ctx, 'dispose', () => clearInterval(timer))
    }
    logger.info('AMB 消息转达已启动：每 ' + String(config.ambPollMs) + ' ms 读一次 get_situation')
  }
}
