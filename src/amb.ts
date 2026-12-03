/**
 * amb.ts — 从 AMB 的 MCP 端点读「主人刚在 AI 工作台里说了什么」。
 *
 * **为什么这个模块必须存在**（本插件真正的存在理由）：
 * AMB 是 **请求-响应**的 MCP 服务端——它没有推送通道（`initialize` 里
 * `capabilities.resources.listChanged = false`），所以他在这里打的字**我只有主动去调才看得见**。
 * 2026-12-03 实测的形状：他在工作台发「继续」，我正忙着改技能/写文件，那句「继续」就一直躺在
 * AMB 的库里，直到我碰巧调了一次 `get_situation` 才看见——中间过去好几分钟。
 *
 * **为什么用 `get_situation` 而不是 `get_answers`**：`get_answers` 的语义是「**自上次问之后**
 * 他答了什么，each once」——它是**消费式**的。用它轮询会把他打的字吃掉，真正要处理它的我
 * 反而看不到了。`get_situation` 只读，返回 `task.asked`（最后一句 + 它的 id），
 * 因此「**id 变了 = 有新消息**」是个不消费的判据。
 *
 * 代价：`get_situation` 一次返回几 KB（含画布结构）。本机 HTTP、间隔数十秒，可接受；
 * 不为了省这点字节去换一个会吃消息的接口。
 */

/** AMB 里「他最后说的那句话」。`id` 是稳定的比较键，`what` 区分是打字还是答面板。 */
export interface AmbAsked {
  what: string
  text: string
  id: string
}

/**
 * 他在工作台里对某个提问的选择。
 *
 * ⚠ **`get_situation` 返回的 `user_answers` 是消费式的**（2026-12-03 实测）：
 * 连调两次，第一次带 `user_answers`、第二次就没有了。也就是说这个「只读」入口
 * 会**把答案读走**。后果很重：插件每 20 秒调一次，就等于把他点的每个选项都吃掉，
 * 而只看 `asked.id` 的判据永远看不见它们——他点了「存搭配」，我什么都没收到。
 * 所以读到就必须**立刻转达**，不能等下一次。
 */
export interface AmbUserAnswer {
  panel: string
  question: string
  choice: string[]
  labels: string[]
}

/** `get_situation` 里本模块关心的那一层（其余字段不取，避免绑死它的完整形状）。 */
export interface AmbSituation {
  asked?: AmbAsked
  /** 他刚点的选项；因为读一次就消失，读到即要处理。 */
  answers: AmbUserAnswer[]
  taskTitle?: string
  taskId?: string
}

/** 把 `get_situation` 的任意返回压成 AmbSituation。纯函数——坏形状一律返回 undefined 而非抛错。 */
export function parseSituation(raw: unknown): AmbSituation | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  const task = obj.task
  const out: AmbSituation = { answers: [] }
  if (task !== null && typeof task === 'object') {
    const t = task as Record<string, unknown>
    if (typeof t.id === 'string' && t.id !== '') out.taskId = t.id
    if (typeof t.title === 'string' && t.title !== '') out.taskTitle = t.title
    const asked = t.asked
    if (asked !== null && typeof asked === 'object') {
      const a = asked as Record<string, unknown>
      // 三个字段缺一不可：「没有 id 就问不出『变了没有』」，没有 text 就没有可转达的内容
      if (typeof a.id === 'string' && a.id !== '' && typeof a.text === 'string' && a.text !== '') {
        out.asked = {
          what: typeof a.what === 'string' ? a.what : 'message',
          text: a.text,
          id: a.id,
        }
      }
    }
  }
  // user_answers 在顶层（不在 task 里）
  const list = obj.user_answers
  if (Array.isArray(list)) {
    for (const item of list) {
      if (item === null || typeof item !== 'object') continue
      const a = item as Record<string, unknown>
      const choice = Array.isArray(a.choice) ? a.choice.filter((x): x is string => typeof x === 'string') : []
      const labels = Array.isArray(a.labels) ? a.labels.filter((x): x is string => typeof x === 'string') : []
      // 没有 label 也没有 choice 的回答等于没内容——转达它只会让我困惑
      if (labels.length === 0 && choice.length === 0) continue
      out.answers.push({
        panel: typeof a.panel === 'string' ? a.panel : '',
        question: typeof a.question === 'string' ? a.question : '',
        choice,
        labels,
      })
    }
  }
  return out
}

/** 一次轮询的裁决结果。 */
export type RemindDecision =
  | { remind: false; baseline: string | undefined }
  | { remind: true; baseline: string | undefined; kind: 'message'; asked: AmbAsked }
  | { remind: true; baseline: string | undefined; kind: 'answer'; answers: AmbUserAnswer[] }

/**
 * 判定这次轮询是否该提醒。纯函数，四条规则各有来源：
 *
 * ① **`answers` 非空 → 立刻提醒**，且优先于一切。`user_answers` 是**消费式**的
 *    （2026-12-03 实测：连调两次，第二次就没有了）——读到不转达就等于把它吃掉。
 *    天然去重：转达后 AMB 那边已清空，下一轮读不到，不会重复。
 * ② `asked` 不存在 → 不提醒（他还没说过话）
 * ③ `baseline` 为 undefined → **只记基线，不提醒**。插件刚起来时 AMB 里那句是**旧的**；
 *    若把它当新消息，每次重启都会重放一遍同一句话（噪音，且会让我误以为他又说了）。
 * ④ `asked.id === baseline` → 不提醒。id 是 AMB 给的稳定标识，比时间戳可靠。
 *
 * @param situation - 本轮读到的现场
 * @param baseline - 上一轮记下的 asked id；undefined 表示尚未建立基线
 * @returns 裁决；`remind: true` 时带 `kind` 区分是打字还是点选
 */
export function decideRemind(situation: AmbSituation | undefined, baseline: string | undefined): RemindDecision {
  if (situation === undefined) return { remind: false, baseline }
  // 纯函数边界：调用方可能是手写样本或旧形状，不假设 answers 一定存在
  const answers = Array.isArray(situation.answers) ? situation.answers : []
  if (answers.length > 0) {
    return { remind: true, baseline, kind: 'answer', answers }
  }
  const asked = situation.asked
  if (asked === undefined) return { remind: false, baseline }
  if (baseline === undefined) return { remind: false, baseline: asked.id }
  if (asked.id === baseline) return { remind: false, baseline: asked.id }
  return { remind: true, baseline: asked.id, kind: 'message', asked }
}

/** 注入到会话里的那段文字（他说的话）。**只转达，不替他解释**——他要的是提醒，不是摘要。 */
export function reminderText(asked: AmbAsked, taskTitle?: string): string {
  const where = taskTitle === undefined ? 'AMB 的 AI 工作台' : 'AMB 的 AI 工作台（任务：' + taskTitle + '）'
  const tail = asked.what === 'answer' ? '（这是他对某个提问的选择）' : ''
  return (
    '【AMB 提醒】' + where + ' 里他刚说了：\n\n' + asked.text + tail +
    '\n\n用 mcp__amb__get_situation 看现场，用 mcp__amb__get_answers 取他选了什么。'
  )
}

/**
 * 注入到会话里的那段文字（他点的选项）。
 *
 * 与 {@link reminderText} 分开，因为**后面那句提醒不一样**：打字可以靠 `asked` 再读一次，
 * 而面板答案被 `get_situation` 读过就没了——这次没抓住就真的丢了。
 */
export function answerReminderText(answers: readonly AmbUserAnswer[], taskTitle?: string): string {
  const where = taskTitle === undefined ? 'AMB 的 AI 工作台' : 'AMB 的 AI 工作台（任务：' + taskTitle + '）'
  const lines = answers.map((a) => {
    const what = a.labels.length > 0 ? a.labels.join('、') : a.choice.join('、')
    const question = a.question === '' ? '' : '（回答提问「' + a.question + '」）'
    return '· ' + what + question
  })
  return (
    '【AMB 提醒】' + where + ' 里他刚点了选项：\n\n' + lines.join('\n') +
    '\n\n用 mcp__amb__get_situation 看现场。⚠ 这条答案读过就被 AMB 消费掉了，别指望再读到一次。'
  )
}

/** 一次 JSON-RPC 调用的最小客户端。 */
async function callTool(port: number, name: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/anomalous/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      signal: ctrl.signal,
    })
    if (!res.ok) return undefined
    const body = (await res.json()) as Record<string, unknown>
    const result = body.result
    if (result === null || typeof result !== 'object') return undefined
    const r = result as Record<string, unknown>
    // structuredContent 是服务端已解析好的对象，优先用它；只给 content 的老实现再退一步 parse
    if (r.structuredContent !== undefined && r.structuredContent !== null) return r.structuredContent
    const content = r.content
    if (Array.isArray(content) && content.length > 0) {
      const first = content[0] as Record<string, unknown>
      if (typeof first.text === 'string') {
        try {
          return JSON.parse(first.text)
        } catch {
          return undefined
        }
      }
    }
    return undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 取一次现场（只读）。
 *
 * 失败一律返回 undefined，**绝不抛**——调用方是定时器，而定时器里逃逸的异常会杀死宿主
 * web 进程（dsh-agent-cluster 2026-09-14 的真实事故：消息到达 1 秒后进程消失）。
 * 「这一轮没读到」是正常状态（ComfyUI 没起 / 他还没用过 AMB），不是故障。
 *
 * @param taskId - **必须给**才读得到他的任务。AMB 按 User-Agent 区分 AI 客户端并各给一套任务
 *   （2026-12-03 实测四次稳定复现），裸调用读到的是本插件自己那个永远空着的任务。
 *   传空串 = 不指定，等于放弃这一轮（返回的 taskId 会是别的任务，调用方据此判失效）。
 */
export async function fetchSituation(port: number, timeoutMs = 6000, taskId = ''): Promise<AmbSituation | undefined> {
  const args: Record<string, unknown> = taskId === '' ? {} : { task: taskId }
  const raw = await callTool(port, 'get_situation', args, timeoutMs)
  if (raw === undefined) return undefined
  return parseSituation(raw)
}
