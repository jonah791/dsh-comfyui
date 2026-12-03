/**
 * amb.test.mjs —— amb.ts 的纯函数套件（离线、零网络）。
 *
 * 守的是**「消息提醒」这件事的判据**，不是「代码能跑」：
 *   - 首次见到一句话只记基线、不提醒（否则 web 每次重启都重放同一句，成为噪音）
 *   - 同一个 id 只提醒一次（AMB 的 id 是稳定键，比时间戳可靠）
 *   - 坏形状一律不抛（调用方是定时器，定时器里逃逸的异常会杀死宿主进程）
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseSituation, decideRemind, reminderText, answerReminderText } from '../lib/amb.js'

// ---------- parseSituation ----------

test('parseSituation 取到 asked（what/text/id 齐全）与 task 元信息', () => {
  const s = parseSituation({ task: { id: 'T1', title: '出张图', asked: { what: 'message', text: '继续', id: 'a1' } } })
  assert.deepEqual(s.asked, { what: 'message', text: '继续', id: 'a1' })
  assert.equal(s.taskId, 'T1')
  assert.equal(s.taskTitle, '出张图')
})

test('parseSituation 缺 id 或 text 就不算有消息（两条都是判据的一部分）', () => {
  assert.equal(parseSituation({ task: { asked: { what: 'message', text: '继续' } } }).asked, undefined)
  assert.equal(parseSituation({ task: { asked: { what: 'message', id: 'a1' } } }).asked, undefined)
  assert.equal(parseSituation({ task: { asked: { what: 'message', text: '', id: 'a1' } } }).asked, undefined)
})

test('parseSituation 坏形状一律返回而不抛（定时器不许因它死）', () => {
  for (const bad of [undefined, null, 0, 'x', [], { task: null }, { task: 'x' }, { task: { asked: 'x' } }, { task: { asked: null } }]) {
    assert.doesNotThrow(() => parseSituation(bad))
  }
  assert.equal(parseSituation(undefined), undefined)
})

test('parseSituation 在最外层坏形状时返回 undefined', () => {
  assert.equal(parseSituation(undefined), undefined)
  assert.equal(parseSituation(null), undefined)
  assert.equal(parseSituation('x'), undefined)
})

test('parseSituation what 缺失时按 message 兜底（不丢消息本身）', () => {
  assert.equal(parseSituation({ task: { asked: { text: 'hi', id: 'a1' } } }).asked.what, 'message')
})

// ---------- decideRemind ----------

test('decideRemind 没有 asked 时既不提醒也不动基线', () => {
  const r = decideRemind({}, undefined)
  assert.equal(r.remind, false)
  assert.equal(r.baseline, undefined)
})

test('decideRemind 首次见到只记基线、不提醒（防重启重放）', () => {
  const r = decideRemind({ asked: { what: 'message', text: '继续', id: 'a1' } }, undefined)
  assert.equal(r.remind, false)
  assert.equal(r.baseline, 'a1')
})

test('decideRemind id 没变不提醒', () => {
  const r = decideRemind({ asked: { what: 'message', text: '继续', id: 'a1' } }, 'a1')
  assert.equal(r.remind, false)
  assert.equal(r.baseline, 'a1')
})

test('decideRemind id 变了就提醒，并把基线推到新 id', () => {
  const r = decideRemind({ asked: { what: 'message', text: '再来一张', id: 'a2' } }, 'a1')
  assert.equal(r.remind, true)
  assert.equal(r.asked.text, '再来一张')
  assert.equal(r.baseline, 'a2')
})

test('decideRemind 同一句新消息只提醒一次（第二轮用返回的基线就不响）', () => {
  const sit = { asked: { what: 'message', text: '再来一张', id: 'a2' } }
  const first = decideRemind(sit, 'a1')
  assert.equal(first.remind, true)
  assert.equal(decideRemind(sit, first.baseline).remind, false)
})

test('decideRemind 现场读不到时保留旧基线（不把它抹成 undefined 导致下一轮重放）', () => {
  const r = decideRemind(undefined, 'a1')
  assert.equal(r.remind, false)
  assert.equal(r.baseline, 'a1')
})

// ---------- reminderText ----------

test('reminderText 原样带走他的原话，不替我解释', () => {
  const t = reminderText({ what: 'message', text: '右边那只手画坏了', id: 'a1' }, '出图')
  assert.match(t, /右边那只手画坏了/)
  assert.match(t, /AMB/)
  assert.match(t, /出图/)
})

test('reminderText 无任务标题时也成句，不漏字面上的 undefined', () => {
  const t = reminderText({ what: 'message', text: '继续', id: 'a1' }, undefined)
  assert.match(t, /继续/)
  assert.doesNotMatch(t, /undefined/)
})

test('reminderText 对 answer 型补一句说明（它和打字不是一回事）', () => {
  const t = reminderText({ what: 'answer', text: '选第二张', id: 'a1' }, undefined)
  assert.match(t, /选第二张/)
  assert.match(t, /选择/)
})

// ---------- 面板答案（user_answers）----------
// 这一组是 2026-12-03 的真实漏报修出来的：他在工作台点了「存搭配」，插件什么都没收到，
// 因为判据只看 asked.id，而点选走的是 user_answers 这条独立的、且**读一次就消失**的路。

test('parseSituation 解析顶层 user_answers（它在顶层，不在 task 里）', () => {
  const s = parseSituation({
    task: { asked: { what: 'message', text: '继续', id: 'a1' } },
    user_answers: [{ panel: 'p9', question: 'answer', choice: ['o1'], labels: ['存搭配（我建议这个）'] }],
  })
  assert.equal(s.answers.length, 1)
  assert.deepEqual(s.answers[0].labels, ['存搭配（我建议这个）'])
  assert.deepEqual(s.answers[0].choice, ['o1'])
  assert.equal(s.answers[0].panel, 'p9')
})

test('parseSituation 无 user_answers 时给空数组（不是 undefined，调用方不必再判空）', () => {
  assert.deepEqual(parseSituation({ task: {} }).answers, [])
  assert.deepEqual(parseSituation({}).answers, [])
})

test('parseSituation 丢掉空回答（没 label 也没 choice 的转达过去只会让我困惑）', () => {
  const s = parseSituation({ user_answers: [{ panel: 'p1', question: 'q' }, { labels: ['有用'] }] })
  assert.equal(s.answers.length, 1)
  assert.deepEqual(s.answers[0].labels, ['有用'])
})

test('decideRemind 面板答案优先于 asked，且不需要基线', () => {
  const sit = {
    asked: { what: 'message', text: '继续', id: 'a1' },
    answers: [{ panel: 'p9', question: 'answer', choice: ['o1'], labels: ['存搭配'] }],
  }
  const r = decideRemind(sit, 'a1') // asked 没变，但答案在 ⇒ 必须提醒
  assert.equal(r.remind, true)
  assert.equal(r.kind, 'answer')
  assert.equal(r.answers[0].labels[0], '存搭配')
})

test('decideRemind 首批启动时读到面板答案也要提醒（它读过就没了，没有「基线」这回事）', () => {
  const sit = { answers: [{ panel: 'p9', question: 'answer', choice: ['o1'], labels: ['存搭配'] }] }
  assert.equal(decideRemind(sit, undefined).remind, true)
})

test('decideRemind answers 为空数组时回落到 asked 判据', () => {
  const sit = { answers: [], asked: { what: 'message', text: '再来一张', id: 'a2' } }
  const r = decideRemind(sit, 'a1')
  assert.equal(r.remind, true)
  assert.equal(r.kind, 'message')
})

test('decideRemind 缺 answers 字段的旧形状不抛（纯函数边界不信任外部形状）', () => {
  assert.doesNotThrow(() => decideRemind({ asked: { what: 'message', text: 'x', id: 'a1' } }, 'a1'))
  assert.equal(decideRemind({ asked: { what: 'message', text: 'x', id: 'a1' } }, 'a1').remind, false)
})

test('answerReminderText 带上他选的原文与那句提问', () => {
  const t = answerReminderText(
    [{ panel: 'p9', question: 'AMB 摸完了，接下来做哪个？', choice: ['o1'], labels: ['存搭配（我建议这个）'] }],
    '出图',
  )
  assert.match(t, /存搭配（我建议这个）/)
  assert.match(t, /AMB 摸完了/)
  assert.match(t, /出图/)
  assert.match(t, /消费/) // 必须提醒我自己：这条答案不会再出现第二次
})

test('answerReminderText 多个答案逐条列出', () => {
  const t = answerReminderText(
    [
      { panel: 'p1', question: 'q1', choice: ['a'], labels: ['第一项'] },
      { panel: 'p2', question: 'q2', choice: ['b'], labels: ['第二项'] },
    ],
    undefined,
  )
  assert.match(t, /第一项/)
  assert.match(t, /第二项/)
  assert.doesNotMatch(t, /undefined/)
})
