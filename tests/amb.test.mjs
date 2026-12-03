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
import { parseSituation, decideRemind, reminderText } from '../lib/amb.js'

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
