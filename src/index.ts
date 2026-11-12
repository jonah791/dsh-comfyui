/**
 * dsh-comfyui — ComfyUI 操控插件（2026-08-19 主人需求）
 *
 * 封装 comfyui-skill CLI（https://github.com/HuangYuChuh/ComfyUI_Skill_CLI）为 DSH 工具面，
 * 支撑主人 Anima 生图体系（E:\anima，服务器 127.0.0.1:8300）：
 *   server status/stats · list/info · submit/run/status/cancel · queue · models · free
 *
 * 设计：
 * - 子进程调用 comfyui-skill（--json 结构化输出），零重复实现（复用主人已验证的 CLI）
 * - workspaceDir 指向 comfyui-manager/workspace（config.json + data/ 所在）
 * - 服务器离线时返回结构化错误（status=offline），不抛异常
 * - 工具面 = 8 个：状态/工作流/提交/执行/任务/队列/模型/显存
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, copyFileSync, openSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildCliArgs, appendOption, appendArgsOption, cliError,
  planWorkflowsCliArgs, planModelsCliArgs, planQueueCliArgs, planTaskCliArgs,
  needsStats, composeStatusResult, composeSubmitResult,
  type CliResult,
} from './cli.js'
import { discoverWorkflows, parseWorkspaceConfig, type ScanChild, type ScanEntry } from './workflows.js'
import { pyvenvCfgPath, parsePyvenvHome, basePythonPath } from './venv.js'
import {
  applyLoraOverride, buildApiFromWorkflow, submitPrompt, describeSubmitFailure,
  readPowerLoraEntries, chainLorasInApi,
  type AnimaSpec,
} from './anima.js'

export const name = 'agent-comfyui'
export const inject = ['tools'] as const

export interface Config {
  /** comfyui-skill 可执行文件（PATH 内命令名或绝对路径） */
  comfyuiBin: string
  /** comfyui-manager workspace 目录（config.json + data/ 所在） */
  workspaceDir: string
  /** 子进程超时（ms） */
  timeoutMs: number
  /** ComfyUI 安装目录（comfy_start 用） */
  comfyuiDir: string
  /** ComfyUI python（comfy_start 用） */
  comfyuiPython: string
  /** ComfyUI 端口 */
  comfyuiPort: number
  /** Anima 工作流目录（comfy_anima 用：<此目录>/<workflow>/workflow.json） */
  animaWorkflowDir: string
  /** 孤儿化启动器路径（切断父链，web 重启不连带杀掉 ComfyUI）；空串 = 直接 spawn */
  spawnDetachedPath: string
}
export const Config = z.object({
  comfyuiBin: z.string().default('comfyui-skill'),
  workspaceDir: z.string().default('E:/alice/anima/02-技能包/comfyui-good-anima/comfyui-manager/workspace'),
  timeoutMs: z.number().default(120000),
  comfyuiDir: z.string().default('D:/桌面/ComfyUI'),
  comfyuiPython: z.string().default('D:/桌面/ComfyUI/.venv/Scripts/python.exe'),
  comfyuiPort: z.number().default(8300),
  animaWorkflowDir: z.string().default('E:/alice/anima/02-技能包/comfyui-good-anima/comfyui-manager/workspace/data/local'),
  spawnDetachedPath: z.string().default('E:/alice/self-plugins/dsh-agent-nodeforge/scripts/spawn-detached.mjs'),
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** python --version 探活（短超时）。 */
function pythonVersion(pythonPath: string, timeoutMs = 10000): Promise<{ ok: boolean; version: string; reason?: string }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(pythonPath, ['--version'], { windowsHide: true })
    } catch (err) {
      resolve({ ok: false, version: '', reason: String(err) })
      return
    }
    let out = ''
    let errOut = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已退出 */ }
      resolve({ ok: false, version: out.trim(), reason: 'python --version 超时（' + timeoutMs + 'ms）' })
    }, timeoutMs)
    child.stdout?.on('data', (d: Buffer) => { out += d.toString('utf8') })
    child.stderr?.on('data', (d: Buffer) => { errOut += d.toString('utf8') })
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, version: '', reason: e.message }) })
    child.on('close', (code) => {
      clearTimeout(timer)
      const v = (out + errOut).trim()
      resolve({ ok: code === 0, version: v, ...(code !== 0 ? { reason: 'python --version 退出 code=' + String(code) + '：' + v } : {}) })
    })
  })
}

/** venv 断裂检测：pyvenv.cfg 的 home 指向不存在的 base 解释器。（路径推导与文本解析在 venv.ts，纯函数） */
function venvBrokenInfo(pythonPath: string): { cfgPath: string; broken: boolean; home: string } {
  const cfgPath = pyvenvCfgPath(pythonPath)
  if (!existsSync(cfgPath)) return { cfgPath, broken: false, home: '' }
  try {
    const cfg = readFileSync(cfgPath, 'utf8')
    const home = parsePyvenvHome(cfg)
    // null = 文件里没有 home 行（未断裂）；'' = 有 home 行但值为空（仍按原语义探 join('', 'python.exe')）
    if (home === null) return { cfgPath, broken: false, home: '' }
    return { cfgPath, broken: !existsSync(basePythonPath(home)), home }
  } catch {
    return { cfgPath, broken: false, home: '' }
  }
}

/** 修复 venv：把 pyvenv.cfg 的 home 指向候选 base（备份原文件），逐个候选验证。 */
async function repairVenv(pythonPath: string, cfgPath: string, brokenHome: string): Promise<{ ok: boolean; reason?: string }> {
  const candidates = [
    '<home>/scoop/apps/python312/current',
    '<home>/scoop/apps/python/current',
  ]
  let orig = ''
  try { orig = readFileSync(cfgPath, 'utf8') } catch (e) { return { ok: false, reason: '读取 pyvenv.cfg 失败: ' + String(e) } }
  const backup = cfgPath + '.bak'
  if (!existsSync(backup)) {
    try { copyFileSync(cfgPath, backup) } catch { /* 备份非必需 */ }
  }
  for (const base of candidates) {
    if (!existsSync(join(base, 'python.exe'))) continue
    try {
      writeFileSync(cfgPath, orig.replace(/^home\s*=.*$/m, 'home = ' + base.replace(/[\\/]+$/, '')), 'utf8')
    } catch { continue }
    const vc = await pythonVersion(pythonPath)
    if (vc.ok) return { ok: true }
    try { writeFileSync(cfgPath, orig, 'utf8') } catch { /* 还原失败继续 */ }
  }
  try { writeFileSync(cfgPath, orig, 'utf8') } catch { /* 兜底还原 */ }
  return { ok: false, reason: 'venv 断裂（home=' + brokenHome + '），候选 base 均无法修复' }
}

/** python 环境预检：存在性 + venv 断裂检测/自愈 + 可执行探活。返回可用 python 路径。 */
async function checkPythonEnv(pythonPath: string): Promise<{ ok: boolean; pythonPath: string; reason?: string; repaired?: boolean }> {
  if (!existsSync(pythonPath)) {
    return { ok: false, pythonPath, reason: 'python 不存在: ' + pythonPath + '（可 plugin_configure dsh-comfyui 改 comfyuiPython）' }
  }
  const vb = venvBrokenInfo(pythonPath)
  const vc = await pythonVersion(pythonPath)
  if (vc.ok) return { ok: true, pythonPath, ...(vb.broken ? { reason: '（注：venv home 指向缺失，但探活通过，可运行）' } : {}) }
  if (vb.broken) {
    const rep = await repairVenv(pythonPath, vb.cfgPath, vb.home)
    if (rep.ok) {
      const vc2 = await pythonVersion(pythonPath)
      if (vc2.ok) return { ok: true, pythonPath, repaired: true }
    }
    return { ok: false, pythonPath, reason: rep.reason ?? vc.reason }
  }
  return { ok: false, pythonPath, reason: vc.reason ?? 'python 不可执行' }
}

/** 调用 comfyui-skill，返回解析后的 JSON（stdout 首 JSON 对象） */
function runCli(config: Config, args: string[], timeoutMs?: number): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(config.comfyuiBin, buildCliArgs(config.workspaceDir, args), {
      windowsHide: true,
      shell: false,
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      resolve({ ok: false, data: null, raw: '', stderr: 'comfyui-skill 超时（' + (timeoutMs ?? config.timeoutMs) + 'ms）' })
    }, timeoutMs ?? config.timeoutMs)
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8') })
    child.on('close', (code) => {
      clearTimeout(timer)
      const trimmed = stdout.trim().replace(/^\uFEFF/, '')
      // 先尝试整体解析（对象或数组）；失败再提取首 JSON 块（--json 输出可能带日志前缀）
      let data: any = null
      try {
        data = JSON.parse(trimmed)
      } catch {
        const objMatch = trimmed.match(/\{[\s\S]*\}/)
        const arrMatch = trimmed.match(/\[[\s\S]*\]/)
        const block = objMatch ?? arrMatch
        if (block !== null) {
          try { data = JSON.parse(block[0]) } catch { data = null }
        }
      }
      resolve({ ok: code === 0, data, raw: trimmed, stderr: stderr.trim() })
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      const e = err as NodeJS.ErrnoException
      const kind = e.code === 'ENOENT'
        ? 'comfyui-skill 未找到（ENOENT）——请确认 CLI 已安装并加入 PATH，或用 plugin_configure dsh-comfyui 设置 comfyuiBin 绝对路径'
        : e.code === 'EACCES'
          ? 'comfyui-skill 无执行权限（EACCES）'
          : '无法启动 comfyui-skill'
      resolve({ ok: false, data: null, raw: '', stderr: kind + '：' + e.message })
    })
  })
}

export function apply(ctx: Context, config: Config): void {
  const logger = ctx.logger('dsh-comfyui')

  // ---------- comfy_anima：Anima 直提（绕过 CLI schema 层） ----------
  ctx.tools.register(defineTool({
    name: 'comfy_anima',
    deferLoading: true,
    description: 'Anima 生图直提：读现役工作流的 workflow.json，把 prompt / 尺寸 / 步数 / 种子 / 基模 / LoRA 链注入后直接 POST /prompt（不走 comfyui-skill CLI —— 時雨流没有 schema.json，CLI 注入不了参数）。参数一律从工作流自身取，只覆盖本工具显式给到的字段，因此主人换基模、删模型都不会让本工具腐化。返回 prompt_id，用 comfy_task 轮询结果。',
    parameters: {
      positive: { type: 'string', description: '正向 prompt（Anima 混合格式：质量词组 + @画师 + tags + 2-4 句自然语言）', required: true },
      negative: { type: 'string', description: '负向 prompt（缺省用工作流自带的长负面词表）' },
      workflow: { type: 'string', description: '工作流名（缺省 anima-v2-timeai-core ＝ 主人主力時雨流）' },
      unet: { type: 'string', description: '覆盖基模文件名（缺省用工作流当前值）' },
      width: { type: 'number', description: '宽（缺省用工作流值）' },
      height: { type: 'number', description: '高（缺省用工作流值）' },
      steps: { type: 'number', description: '步数（缺省用工作流值；時雨流 turbo 模式为 12）' },
      cfg: { type: 'number', description: 'CFG（缺省用工作流值；時雨流 turbo 模式为 1.0）' },
      sampler: { type: 'string', description: '采样器（缺省用工作流值 euler）' },
      scheduler: { type: 'string', description: '调度器（缺省用工作流值 beta57）' },
      seed: { type: 'number', description: '种子（缺省随机）' },
      prefix: { type: 'string', description: '输出前缀（缺省 alice/anima）' },
      loras: { type: 'json', description: '覆盖常驻 LoRA 链：[{lora, strength}]；缺省不动工作流原链' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          promptId: { type: 'string' },
          info: { type: 'json' },
          workflow: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{
        type: 'text',
        text: v.ok
          ? '已提交 ' + String(v.workflow) + '：' + String(v.promptId)
            + '（' + String(v.info?.nodes ?? '?') + ' 节点 · 基模 ' + String(v.info?.unet ?? '?')
            + (Array.isArray(v.info?.loras) && v.info.loras.length > 0 ? ' · LoRA ' + v.info.loras.length + ' 条' : '') + '）'
          : '提交失败：' + String(v.error ?? '').slice(0, 200),
      }],
    },
    async execute(args: {
      positive: string; negative?: string; workflow?: string; unet?: string
      width?: number; height?: number; steps?: number; cfg?: number
      sampler?: string; scheduler?: string; seed?: number; prefix?: string
      loras?: unknown
    }) {
      const wfName = args.workflow ?? 'anima-v2-timeai-core'
      const wfPath = join(config.animaWorkflowDir, wfName, 'workflow.json')
      if (!existsSync(wfPath)) {
        return { ok: false, error: '工作流不存在：' + wfPath }
      }
      let wf: { nodes: never[]; links: never[] }
      try {
        wf = JSON.parse(readFileSync(wfPath, 'utf8')) as typeof wf
      } catch (err) {
        return { ok: false, error: '工作流解析失败：' + String(err) }
      }
      const spec: AnimaSpec = {
        positive: args.positive,
        negative: args.negative,
        unet: args.unet,
        width: args.width,
        height: args.height,
        steps: args.steps,
        cfg: args.cfg,
        sampler: args.sampler,
        scheduler: args.scheduler,
        seed: args.seed,
        prefix: args.prefix,
      }
      // 参数 schema 声明为 json ⇒ 推导类型是 JsonValue，这里运行时收窄
      const rawLoras = Array.isArray(args.loras)
        ? (args.loras as Array<{ lora?: unknown; strength?: unknown }>)
            .filter((it) => typeof it?.lora === 'string')
            .map((it) => ({ lora: it.lora as string, strength: typeof it.strength === 'number' ? it.strength : undefined }))
        : []
      const lorasApplied: string[] = rawLoras.length > 0 ? applyLoraOverride(wf, rawLoras) : []
      const built = buildApiFromWorkflow(wf, spec)
      // rgthree PowerLora 经 API 静默不挂（无 lora 入参、widgets_values 被服务器忽略）
      // ⇒ 取出条目换成标准 LoraLoaderModelOnly 串链。2026-09-30 由 PNG 元数据实测确证。
      const plEntries = readPowerLoraEntries(wf)
      const chained = chainLorasInApi(built.api, plEntries)
      const res = await submitPrompt(config.comfyuiPort, built.api)
      const promptId = res.prompt_id
      // info 用字面量构造：BuildInfo 是 interface（无隐式 index signature），
      // 直接回传不满足 output schema 要求的 JsonValue
      const info = {
        nodes: built.info.nodes,
        unet: built.info.unet,
        posNode: built.info.posNode,
        negNode: built.info.negNode,
        loras: lorasApplied.length > 0 ? lorasApplied : built.info.loras,
        chainedLoras: plEntries.map((it) => it.lora + '@' + String(it.strength ?? 0.8)),
        chainWired: chained.wired,
      }
      if (typeof promptId !== 'string') {
        return { ok: false, workflow: wfName, info, error: describeSubmitFailure(res) }
      }
      return { ok: true, promptId, workflow: wfName, info }
    },
  }))

  // ---------- comfy_status：服务器状态 + 资源 ----------
  ctx.tools.register(defineTool({
    name: 'comfy_status',
    deferLoading: true,
    description: 'ComfyUI 服务器状态：在线/离线、URL、VRAM/RAM/GPU 资源（stats）。生图前先查，防提交到离线服务器。',
    parameters: {
      withStats: { type: 'boolean', description: '附带资源统计（VRAM/RAM/GPU，缺省 false 只查状态）' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          status: { type: 'json' },
          stats: { type: 'json' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{ type: 'text', text: 'ComfyUI：' + String(v.status?.status ?? v.status?.server_id ?? '?') + (v.status?.status === 'online' ? ' 在线' : ' 离线') + (v.error !== undefined ? ' · ' + String(v.error).slice(0, 80) : '') }],
    },
    async execute(args: { withStats?: boolean }) {
      const status = await runCli(config, ['server', 'status'])
      // 只有「显式 withStats===true 且已在线」才发第二次 CLI 调用（判据在 cli.ts:needsStats，纯函数已单测）
      const stats = needsStats(status.data, args.withStats) ? await runCli(config, ['server', 'stats']) : null
      return composeStatusResult(status, stats, args.withStats)
    },
  }))

  // ---------- comfy_start：启动 ComfyUI 服务器 ----------
  ctx.tools.register(defineTool({
    name: 'comfy_start',
    deferLoading: true,
    description: '启动 ComfyUI 服务器（后台 detached 进程，不随 web 退出）：spawn python main.py --listen 127.0.0.1 --port 8300，轮询 system_stats 直到在线（最长 300s，冷启动需 2-4 分钟；超时后进程继续启动，可用 comfy_status 复查）。已在线则直接返回。',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          pid: { type: 'number' },
          url: { type: 'string' },
          status: { type: 'json' },
          error: { type: 'string' },
          // 启动成功且 venv 被自动修复时回这句（:410 的真实返回路径）。
          // 缺它会走到 additionalProperties:false 上——而那正是「venv 刚坏过」的时刻。
          note: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{ type: 'text', text: v.ok ? 'ComfyUI 已启动：' + String(v.url) + (v.pid !== undefined ? '（pid ' + v.pid + '）' : '') : '启动失败：' + String(v.error ?? '').slice(0, 120) }],
    },
    async execute() {
      // 已在线 → 直接返回
      const pre = await runCli(config, ['server', 'status'], 15000)
      if (pre.data?.status === 'online') {
        return { ok: true, url: 'http://127.0.0.1:' + config.comfyuiPort, status: pre.data }
      }
      // python 环境预检（存在性 + venv 断裂自愈 + 可执行探活）——避免 120s 干等静默失败
      const env = await checkPythonEnv(config.comfyuiPython)
      if (!env.ok) {
        return { ok: false, error: 'ComfyUI python 环境异常：' + (env.reason ?? '未知') }
      }
      const pythonPath = env.pythonPath
      // 启动日志落盘（stdout/stderr 重定向到文件——失败时可查，不再 stdio ignore）
      const logPath = join(config.comfyuiDir, '.dsh-comfyui-startup.log')
      let logFd: number | undefined
      try { logFd = openSync(logPath, 'a') } catch { /* 日志打不开不阻塞启动 */ }
      let pid: number | undefined
      try {
        // -u 无缓冲：启动日志实时可读（排障时 tail 不再滞后）
        const pyArgs = ['-u', 'main.py', '--listen', '127.0.0.1', '--port', String(config.comfyuiPort), '--enable-manager', '--preview-method', 'auto']
        // 孤儿化启动（2026-10-28 修）：直接 spawn + detached:true 在 Windows 上**不等于**孤儿化。
        // 守护重启 web 用的是 taskkill /T（沿 ParentProcessId 链遍历）⇒ 直接子进程被连带杀掉。
        // 经一个自灭的中间层转手，父链就断了（对照实验见 spawn-detached.mjs 头注：同一次
        // taskkill /T /F /PID <parent> 下，直接子进程死、转手的活）。这解释了「web 重启后 ComfyUI 消失」。
        const useLauncher = config.spawnDetachedPath !== '' && existsSync(config.spawnDetachedPath)
        const child = useLauncher
          ? spawn(process.execPath, [config.spawnDetachedPath, logPath, '--', pythonPath, ...pyArgs], {
            cwd: config.comfyuiDir,
            detached: true,
            stdio: 'ignore', // 真进程的 stdout/stderr 由启动器接进 logPath
            windowsHide: true,
          })
          : spawn(pythonPath, pyArgs, {
            cwd: config.comfyuiDir,
            detached: true,
            stdio: logFd !== undefined ? ['ignore', logFd, logFd] : 'ignore',
            windowsHide: true,
          })
        if (!useLauncher && config.spawnDetachedPath !== '') {
          logger.warn('spawn-detached 启动器不存在，回退直接 spawn（web 重启仍会连带杀掉 ComfyUI）：' + config.spawnDetachedPath)
        }
        child.unref()
        // 走启动器时 child.pid 是启动器的（它 150ms 后自灭）⇒ 不当作 ComfyUI 的 pid 报出去
        pid = useLauncher ? undefined : child.pid
        // 父进程关闭自己的 fd 副本；子进程已持有重复句柄继续写日志
        if (logFd !== undefined) { try { closeSync(logFd) } catch { /* 忽略 */ } }
        logFd = undefined
        child.on('error', (err) => {
          // spawn 失败（如 python 不可执行）——记录但由轮询/超时统一收尾
          const e = err as NodeJS.ErrnoException
          logger.warn('comfy_start spawn error: ' + e.code + ' ' + e.message)
        })
      } catch (err) {
        if (logFd !== undefined) { try { closeSync(logFd) } catch { /* 忽略 */ } }
        return { ok: false, error: '无法启动 ComfyUI 进程：' + String(err) }
      }
      // 轮询就绪（最长 300s，每 3s 一次）——冷启动实测 2-4 分钟：Manager 启动要 FETCH 180 项
      // 注册表数据 + 冷文件缓存 + Defender 扫描新进程，120s 会误杀正常冷启动（2026-09-01 实测）
      for (let i = 0; i < 100; i += 1) {
        await sleep(3000)
        const st = await runCli(config, ['server', 'status'], 15000)
        if (st.data?.status === 'online') {
          return { ok: true, ...(pid !== undefined ? { pid } : {}), url: 'http://127.0.0.1:' + config.comfyuiPort, status: st.data, ...(env.repaired === true ? { note: 'venv 已自动修复（pyvenv.cfg home 重指向）' } : {}) }
        }
      }
      // 超时诊断：读启动日志尾部（如果有）
      let logTail = ''
      try {
        const content = readFileSync(logPath, 'utf8')
        logTail = content.slice(-800).trim()
      } catch { /* 无日志 */ }
      return { ok: false, ...(pid !== undefined ? { pid } : {}), error: '启动超时（300s 未就绪，冷启动可能仍需更久——进程未杀，稍后用 comfy_status 复查）；进程 pid=' + (pid !== undefined ? String(pid) : '未取得（经孤儿化启动器转手，真 pid 需按端口反查）') + '，启动日志尾：' + (logTail || '（无日志——请检查 ' + config.comfyuiDir + ' 目录权限）') }
    },
  }))

  // ---------- comfy_stop：停止 ComfyUI 服务器（对称于 comfy_start） ----------
  ctx.tools.register(defineTool({
    name: 'comfy_stop',
    deferLoading: true,
    description: '停止 ComfyUI 服务器：按端口找到监听进程并 taskkill /F。需先 comfy_status 确认在线。',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          pid: { type: 'number' },
          result: { type: 'json' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{ type: 'text', text: v.ok ? 'ComfyUI 已停止（pid ' + String(v.pid) + '）' : '停止失败：' + String(v.error ?? '').slice(0, 120) }],
    },
    async execute() {
      // 按端口找监听进程 PID（netstat 解析）
      const pid = await new Promise<number | undefined>((resolve) => {
        const child = spawn('netstat', ['-ano'], { windowsHide: true })
        let out = ''
        child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8') })
        child.on('error', () => resolve(undefined))
        child.on('close', () => {
          const portStr = String(config.comfyuiPort)
          const match = out.split(/\r?\n/).find((line) => {
            const parts = line.trim().split(/\s+/)
            return parts.length >= 5 && parts[1] !== undefined && parts[1].endsWith(':' + portStr) && (parts[3] === 'LISTENING' || parts[3] === 'LISTEN')
          })
          if (match === undefined) { resolve(undefined); return }
          const pidPart = match.trim().split(/\s+/).pop()
          const n = pidPart !== undefined ? parseInt(pidPart, 10) : NaN
          resolve(Number.isFinite(n) && n > 0 ? n : undefined)
        })
      })
      if (pid === undefined) {
        return { ok: false, pid: undefined, result: null, error: '端口 ' + config.comfyuiPort + ' 无监听进程（服务器未运行？）' }
      }
      const killed = await new Promise<boolean>((resolve) => {
        const child = spawn('taskkill', ['/F', '/PID', String(pid)], { windowsHide: true })
        let err = ''
        child.stderr.on('data', (d: Buffer) => { err += d.toString('utf8') })
        child.on('error', () => resolve(false))
        child.on('close', (code) => { resolve(code === 0 || err.includes('successfully')) })
      })
      if (!killed) {
        return { ok: false, pid, result: null, error: 'taskkill 失败（pid=' + pid + '）——可能需要管理员权限' }
      }
      return { ok: true, pid, result: { pid, port: config.comfyuiPort, stopped: true } }
    },
  }))

  // ---------- comfy_workflows：工作流列表/详情 ----------
  ctx.tools.register(defineTool({
    name: 'comfy_workflows',
    deferLoading: true,
    description: '列出可用工作流（含参数 schema）或查看单个工作流详情。ID 格式 <server>/<workflow>（如 local/anima-v2-timeai-core）。',
    parameters: {
      id: { type: 'string', description: '工作流 ID（缺省=列出全部）' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          workflows: { type: 'json' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{ type: 'text', text: v.ok ? '工作流：' + JSON.stringify(v.workflows).slice(0, 120) : '查询失败：' + String(v.error ?? '').slice(0, 80) }],
    },
    async execute(args: { id?: string }) {
      const r = await runCli(config, planWorkflowsCliArgs(args.id))
      const err = cliError(r)
      if (err !== null) return { ok: false, workflows: null, error: err }
      // CLI list 对无 schema 的工作流返回 []——回退扫描 data/ 目录发现工作流（2026-08-19）
      // 同时发现两种格式：目录格式（data/<server>/<name>/workflow.json）和文件格式（data/*.json）
      // 只扫描 config.json 中声明的 server 目录，避免把工作流目录误认为 server 目录
      // 分类判定抽在 workflows.ts（纯函数）；本处只做 IO：把目录树规范化后交给 discoverWorkflows。
      if (Array.isArray(r.data) && r.data.length === 0) {
        try {
          const { readdirSync, existsSync, readFileSync } = await import('node:fs')
          const { join } = await import('node:path')
          const base = join(config.workspaceDir, 'data')
          // 读 config.json 获取 server 列表
          let cfgText = ''
          try { cfgText = readFileSync(join(config.workspaceDir, 'config.json'), 'utf8') } catch { /* 用默认 */ }
          const { serverIds, defaultServer } = parseWorkspaceConfig(cfgText)
          const entries: ScanEntry[] = []
          if (existsSync(base)) {
            for (const entry of readdirSync(base, { withFileTypes: true })) {
              const kind = entry.isDirectory() ? 'dir' as const : entry.isFile() ? 'file' as const : 'other' as const
              // 只扫描 config.json 中声明的 server 目录
              if (kind === 'dir' && serverIds.has(entry.name)) {
                const serverDir = join(base, entry.name)
                const children: ScanChild[] = []
                for (const wf of readdirSync(serverDir, { withFileTypes: true })) {
                  const wfKind = wf.isDirectory() ? 'dir' as const : wf.isFile() ? 'file' as const : 'other' as const
                  // 目录格式探针：data/<server>/<name>/workflow.json
                  children.push({
                    name: wf.name,
                    kind: wfKind,
                    ...(wfKind === 'dir' ? { hasWorkflowJson: existsSync(join(serverDir, wf.name, 'workflow.json')) } : {}),
                  })
                }
                entries.push({ name: entry.name, kind, children })
              } else {
                entries.push({ name: entry.name, kind })
              }
            }
          }
          const found = discoverWorkflows(entries, serverIds, defaultServer)
          if (found.length > 0) return { ok: true, workflows: found }
        } catch { /* 目录扫描失败则返回 CLI 结果 */ }
      }
      return { ok: true, workflows: r.data }
    },
  }))

  // ---------- comfy_submit：提交工作流（非阻塞） ----------
  ctx.tools.register(defineTool({
    name: 'comfy_submit',
    deferLoading: true,
    description: '提交工作流到 ComfyUI 队列（非阻塞，立即返回 prompt_id）。args 为工作流参数 JSON（如 {"prompt": "...", "seed": 123, "width": 920}）。用 comfy_task 查结果。',
    parameters: {
      id: { type: 'string', required: true, description: '工作流 ID（如 local/anima-v2-timeai-core）' },
      args: { type: 'string', description: '参数 JSON 字符串（缺省 = 工作流默认参数）' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          promptId: { type: 'string' },
          result: { type: 'json' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{ type: 'text', text: v.ok ? '已提交 ' + v.promptId : '提交失败：' + String(v.error ?? '').slice(0, 100) }],
    },
    async execute(args: { id: string; args?: string }) {
      const cliArgs = appendArgsOption(['submit', args.id], args.args)
      const r = await runCli(config, cliArgs, 60000)
      return composeSubmitResult(r)
    },
  }))

  // ---------- comfy_run：执行工作流（阻塞轮询） ----------
  ctx.tools.register(defineTool({
    name: 'comfy_run',
    deferLoading: true,
    description: '执行工作流并等待完成（阻塞，最长 timeoutMs）。返回最终状态与输出结果。长任务建议用 comfy_submit + comfy_task 轮询。',
    parameters: {
      id: { type: 'string', required: true, description: '工作流 ID' },
      args: { type: 'string', description: '参数 JSON 字符串' },
      timeoutMs: { type: 'number', description: '等待超时（ms，缺省 120000）' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          result: { type: 'json' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{ type: 'text', text: v.ok ? '执行完成：' + JSON.stringify(v.result).slice(0, 120) : '执行失败：' + String(v.error ?? '').slice(0, 100) }],
    },
    async execute(args: { id: string; args?: string; timeoutMs?: number }) {
      const cliArgs = appendArgsOption(['run', args.id], args.args)
      const r = await runCli(config, cliArgs, args.timeoutMs ?? config.timeoutMs)
      const err = cliError(r)
      if (err !== null) return { ok: false, result: null, error: err }
      return { ok: true, result: r.data }
    },
  }))

  // ---------- comfy_task：任务状态/取消/历史 ----------
  ctx.tools.register(defineTool({
    name: 'comfy_task',
    deferLoading: true,
    description: '任务管理：status=查询执行状态与输出（prompt_id）；cancel=取消任务；history=最近任务列表。',
    parameters: {
      action: { type: 'string', required: true, description: 'status | cancel | history' },
      promptId: { type: 'string', description: 'prompt_id（status/cancel 必填）' },
      workflowId: { type: 'string', description: 'history 时的工作流 ID（如 local/anima-v2-timeai-core）' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          result: { type: 'json' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{ type: 'text', text: v.ok ? '任务 ' + String(v.result?.status ?? '') + '：' + JSON.stringify(v.result).slice(0, 100) : '失败：' + String(v.error ?? '').slice(0, 80) }],
    },
    async execute(args: { action: string; promptId?: string; workflowId?: string }) {
      const plan = planTaskCliArgs(args.action, args.promptId, args.workflowId)
      if (!plan.ok) return { ok: false, result: null, error: plan.error }
      const r = await runCli(config, plan.cliArgs, 60000)
      const err = cliError(r)
      if (err !== null) return { ok: false, result: null, error: err }
      return { ok: true, result: r.data }
    },
  }))

  // ---------- comfy_queue：队列管理 ----------
  ctx.tools.register(defineTool({
    name: 'comfy_queue',
    deferLoading: true,
    description: 'ComfyUI 队列：list=查看运行中/排队任务；clear=清空排队。',
    parameters: {
      action: { type: 'string', required: true, description: 'list | clear' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          result: { type: 'json' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{ type: 'text', text: v.ok ? '队列：' + JSON.stringify(v.result).slice(0, 120) : '失败：' + String(v.error ?? '').slice(0, 80) }],
    },
    async execute(args: { action: string }) {
      const plan = planQueueCliArgs(args.action)
      if (!plan.ok) return { ok: false, result: null, error: plan.error }
      const r = await runCli(config, plan.cliArgs, 60000)
      const err = cliError(r)
      if (err !== null) return { ok: false, result: null, error: err }
      return { ok: true, result: r.data }
    },
  }))

  // ---------- comfy_models：模型列表 ----------
  ctx.tools.register(defineTool({
    name: 'comfy_models',
    deferLoading: true,
    description: 'ComfyUI 模型列表：不传 folder = 所有模型文件夹；传 folder（checkpoints/loras/vae/...）= 该文件夹模型。',
    parameters: {
      folder: { type: 'string', description: '模型文件夹（如 checkpoints、loras）' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          result: { type: 'json' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{ type: 'text', text: v.ok ? '模型：' + JSON.stringify(v.result).slice(0, 120) : '失败：' + String(v.error ?? '').slice(0, 80) }],
    },
    async execute(args: { folder?: string }) {
      const r = await runCli(config, planModelsCliArgs(args.folder), 60000)
      const err = cliError(r)
      if (err !== null) return { ok: false, result: null, error: err }
      return { ok: true, result: r.data }
    },
  }))

  // ---------- comfy_free：释放显存 ----------
  ctx.tools.register(defineTool({
    name: 'comfy_free',
    deferLoading: true,
    description: '释放 ComfyUI GPU 显存并卸载模型（长任务/换模型前调用，防 OOM）。',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          result: { type: 'json' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{ type: 'text', text: v.ok ? '显存已释放' : '失败：' + String(v.error ?? '').slice(0, 80) }],
    },
    async execute() {
      const r = await runCli(config, ['free'], 60000)
      const err = cliError(r)
      if (err !== null) return { ok: false, result: null, error: err }
      return { ok: true, result: r.data }
    },
  }))

  // ---------- comfy_upload：上传文件到 ComfyUI ----------
  ctx.tools.register(defineTool({
    name: 'comfy_upload',
    deferLoading: true,
    description: '上传文件到 ComfyUI 服务器（图片/音频/视频等），用于工作流输入。可从本地路径上传，或用 --from-output 链接上一次工作流输出。需服务器在线。',
    parameters: {
      filePath: { type: 'string', required: true, description: '本地文件路径' },
      fromOutput: { type: 'string', description: '用上次工作流输出作为输入（prompt_id）' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          result: { type: 'json' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{ type: 'text', text: v.ok ? '已上传：' + JSON.stringify(v.result).slice(0, 120) : '上传失败：' + String(v.error ?? '').slice(0, 100) }],
    },
    async execute(args: { filePath: string; fromOutput?: string }) {
      const cliArgs = appendOption(['upload', args.filePath], '--from-output=', args.fromOutput)
      const r = await runCli(config, cliArgs, 120000)
      const err = cliError(r)
      if (err !== null) return { ok: false, result: null, error: err }
      return { ok: true, result: r.data }
    },
  }))

  // ---------- comfy_templates：工作流模板 ----------
  ctx.tools.register(defineTool({
    name: 'comfy_templates',
    deferLoading: true,
    description: '发现 ComfyUI 工作流模板和子图：list=列出可用模板。需服务器在线。',
    parameters: {
      action: { type: 'string', description: 'list=列出模板（缺省）' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          result: { type: 'json' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{ type: 'text', text: v.ok ? '模板：' + JSON.stringify(v.result).slice(0, 120) : '失败：' + String(v.error ?? '').slice(0, 80) }],
    },
    async execute(args: { action?: string }) {
      const r = await runCli(config, ['templates', 'list'], 60000)
      const err = cliError(r)
      if (err !== null) return { ok: false, result: null, error: err }
      return { ok: true, result: r.data }
    },
  }))

  // ---------- comfy_nodes：节点发现 ----------
  ctx.tools.register(defineTool({
    name: 'comfy_nodes',
    deferLoading: true,
    description: '发现 ComfyUI 可用节点：list=列出所有节点类型及其输入参数。需服务器在线。',
    parameters: {
      action: { type: 'string', description: 'list=列出节点（缺省）' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          result: { type: 'json' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{ type: 'text', text: v.ok ? '节点：' + JSON.stringify(v.result).slice(0, 120) : '失败：' + String(v.error ?? '').slice(0, 80) }],
    },
    async execute(args: { action?: string }) {
      const r = await runCli(config, ['nodes', 'list'], 60000)
      const err = cliError(r)
      if (err !== null) return { ok: false, result: null, error: err }
      return { ok: true, result: r.data }
    },
  }))

  // ---------- comfy_logs：服务器日志 ----------
  ctx.tools.register(defineTool({
    name: 'comfy_logs',
    deferLoading: true,
    description: '查看 ComfyUI 服务器日志：show=显示最近的 ComfyUI 日志输出。需服务器在线。',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          result: { type: 'json' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{ type: 'text', text: v.ok ? '日志：' + JSON.stringify(v.result).slice(0, 200) : '失败：' + String(v.error ?? '').slice(0, 80) }],
    },
    async execute() {
      const r = await runCli(config, ['logs', 'show'], 30000)
      const err = cliError(r)
      if (err !== null) return { ok: false, result: null, error: err }
      return { ok: true, result: r.data }
    },
  }))

  ctx.effect(() => {
    logger.info('ready（comfyui-skill 操控面：14 工具；workspace=' + config.workspaceDir + '；服务器离线时工具返回结构化错误）')
    return () => { /* 清理 */ }
  })
}
