/**
 * invariants.test.mjs —— dsh-comfyui v0.2.0 的不变量（爆改后重写 · 2026-12-03）
 *
 * 这些断言守的不是「代码能跑」，而是**这次爆改的定位**：
 * 本插件只做 AMB 做不到的两件事，任何一条回退都算退步，测试要红。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')

test('I1 只注册两个工具：comfy_status / comfy_server', () => {
  const src = read('src/index.ts')
  const names = [...src.matchAll(/name: '(comfy_[a-z0-9_]+)'/g)].map((m) => m[1])
  assert.deepEqual(names.sort(), ['comfy_server', 'comfy_status'])
})

test('I2 已退役的模块不再被引用，且文件确实删了', () => {
  const src = read('src/index.ts')
  for (const dead of ['./cli.js', './anima.js', './workflows.js']) {
    assert.ok(!src.includes(dead), 'index.ts 不该再 import ' + dead)
  }
  for (const f of ['src/cli.ts', 'src/anima.ts', 'src/workflows.ts']) {
    assert.ok(!existsSync(join(ROOT, f)), f + ' 应已删除（对应能力已在 AMB）')
  }
})

test('I3 probe 同时提供 ComfyUI 与 AMB 两条探测', () => {
  const src = read('src/probe.ts')
  assert.match(src, /export async function probeComfy/)
  assert.match(src, /export async function probeAmb/)
  // probed_via 只在直连实现里出现：插件模块重载是否生效靠它自证，不靠 mtime
  assert.match(src, /probed_via: 'direct-http'/)
})

test('I4 包入口不指源码', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.main, 'lib/index.js')
  assert.ok(!String(pkg.main).endsWith('.ts'), 'main 不能指向 .ts')
})

test('I5 停止必须 taskkill /T 杀进程树', () => {
  const src = read('src/index.ts')
  assert.match(src, /'\/T', '\/F', '\/PID'/, 'venv 的 python.exe 可能只是 shim，只杀它会留孤儿占着端口')
})

test('I6 启动必须走孤儿化启动器', () => {
  const src = read('src/index.ts')
  assert.match(src, /spawnDetachedPath/)
  assert.match(src, /detached: true/)
})

test('I7 test 脚本必须包含编译步骤（防假绿）', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.match(pkg.scripts.test, /tsc/, '只跑 node --test 会让类型错误在绿灯下溜过')
})

test('I8 版本三处一致，description 写明它是 AMB 的辅助插件', () => {
  // 不写死某个字面版本号——那只是「升版时再来改一次测试」，不是不变量。
  // 真正的不变量是**同一份版本号在三个地方说同一件事**：
  // 2026-12-03 实测踩过：package.json 升到 0.3.0 时 dsh-plugin.json 还留着 0.1.1、README 整个还是 v0.1.0 的 14 工具版本。
  const pkg = JSON.parse(read('package.json'))
  const manifest = JSON.parse(read('dsh-plugin.json'))
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'package.json 的版本要是三段 semver')
  assert.equal(manifest.version, pkg.version, 'dsh-plugin.json 的 version 必须跟 package.json 一致')
  assert.match(pkg.description, /AMB/, 'description 要写明它是 AMB 的辅助插件')
  const badge = read('README.md').match(/badge\/version-(\d+\.\d+\.\d+)-/)
  assert.ok(badge, 'README 要有版本徽章，否则读者看不出它对应哪一版')
  assert.equal(badge[1], pkg.version, 'README 的版本徽章要跟 package.json 一致')
})

test('I9 必须声明 inject = [tools]', () => {
  const src = read('src/index.ts')
  // 漏这一行时：web 起得来，但插件注册失败、工具面里没有 comfy_*，
  // 日志只有一句 cannot get property "tools" without inject —— 安静得像没装过。
  assert.match(src, /export const inject = \['tools'\] as const/)
})
