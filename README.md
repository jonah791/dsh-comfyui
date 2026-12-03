<!--
  DSH 插件生态公约声明（plugin-ecosystem-convention · 组合优先/声明清晰/兼容优先）
  purpose: AMB（Anomalous Model Browser）的辅助插件，只补它结构上做不到的三件事——进程外体检、服务启停、把主人在 AMB 工作台里说的话转达到会话
  inject: 'tools'
  tools: comfy_status, comfy_server（2 个工具）+ 后台 AMB 消息轮询（不占工具面）
  runtime: host-only
  envDeps: 本机 ComfyUI 安装（comfyuiDir / comfyuiPython / comfyuiPort）+ AMB 插件（跑在 ComfyUI 进程里，提供 /anomalous/mcp）
  boundary: 能启停本机 ComfyUI 进程、按端口 taskkill 整棵树、改写 .venv/pyvenv.cfg 自愈 venv、向 DSH 会话注入一条 source.kind='dsh-comfyui-amb' 的用户消息；不读不写 AMB 的文件与配置，不改画布、不出图、不碰模型库、不重复它任何一个工具
  compat: cordis ^4.0.1 / schemastery ^3.18.1-rc.1 / dsh-tools ^0.1.0-rc.6 / dsh-llm / dsh-agent / dsh-session
-->
# dsh-comfyui

<p align="center">
  <a href="https://github.com/jonah791/dsh-comfyui"><img src="https://img.shields.io/badge/version-0.3.0-blue" alt="version"></a>
  <img src="https://img.shields.io/badge/License-MIT-green" alt="license">
  <img src="https://img.shields.io/badge/TypeScript-3178C6" alt="TypeScript">
</p>

**一句话**：AMB 的辅助插件——只做它结构上做不到的三件事，其余全部交给它。

## 为什么不重做一遍

[Anomalous Model Browser](https://github.com/DemonGatanjieu/Anomalous_Model_Browser) 是 ComfyUI 的伴侣插件，自带一个 MCP 服务（`http://127.0.0.1:<端口>/anomalous/mcp`），52 个工具覆盖模型库、图库、画布读写、跑图、修缺模型、提示词、搭配、工作流、TTS。**它已经做好的事，在这里再实现一遍只会造出第二真源。**

判据因此只有一条：**这件事 AMB 结构上做得到吗？** 做得到 → 不做。做不到 → 才做。

按这条筛下来只剩三件：

| 缺口 | 为什么 AMB 做不到 |
|---|---|
| **进程外视角** | AMB 跑在 ComfyUI 进程里。ComfyUI 挂了，它也没了——它报不了「我自己死了」。 |
| **启停服务** | 同一个理由：进程没了，就没法叫醒自己。 |
| **把他的话转达到会话** | AMB 是**请求-响应**式 MCP，没有推送通道（`initialize` 报 `resources.listChanged = false`）。他在这里打的字，只有宿主主动去调才看得见。 |

## 工具

| 工具 | 唯一职责 | 关键读数 |
|---|---|---|
| `comfy_status` | 这台机器现在**能不能跑图** | `online` / `gpu` / `vram_free_gb` / `vram_total_gb` / `ram_free_gb` / `queue_running` / `queue_pending` / `disk_free_gb` / `version_drift` / `amb_online` / `pid` / `python_ok` |
| `comfy_server` | 让它**变成某种状态** | `action=start`（孤儿化进程，等 API 真就绪，最长 300s）/ `stop`（按端口找监听进程，`taskkill /T` 杀整棵树并等端口释放）/ `restart` |

**为什么是显存而不是别的**：出图前唯一真正会卡住的资源就是显存，而 AMB 的 52 个工具没有一处暴露 `vram_free`——`run_status` 只在**失败之后**说失败。2026-12-03 本机实测：total 11.9 GB、free 只有 5.5 GB（PyTorch 只占 64 MB，其余是别的程序占的），这个数不看见就会误判「能跑」。

**为什么报 `version_drift`**：`/system_stats` 的 `comfy_package_versions` 里 `installed ≠ required` 这类漂移**不报错**，只是某些功能悄悄缺一块。本机实测 `comfyui-workflow-templates` 是 0.11.70 而要求 0.11.96。插件只做机械比对（两个字符串不等），不判断该不该升级——那是使用者的决定。

## 消息转达（这个插件的核心）

`ambPollMs > 0`（默认 20000）时，插件在后台按间隔读一次 AMB 的 `get_situation`，看 `task.asked.id` 变没变；变了就把它投进会话。

三个设计约束，每个都对应一次真实事故：

**① 用 `get_situation` 而不是 `get_answers`。** 后者语义是「自上次问之后他答了什么，each once」——**消费式**。拿它轮询会把他打的字吃掉，真正要处理它的宿主反而看不到。`get_situation` 只读，`asked.id` 是稳定的比较键。

**② 首次见到只记基线、不提醒。** 插件启动时 AMB 里那句是**旧的**；把它当新消息会导致每次 web 重启都重放同一句话，很快变成噪音，还会让人误以为他又说了一遍。

**③ 注入的消息带自己的 `source.kind`。** 不是装饰：会话选择只认 `source.kind === 'user'` 的真实输入（见 `lastRealUserAt`）。少了这个标记，提醒自己会把「最新会话」一步步拉偏，形成自我强化循环——这是 2026-09-03 telegram 错投事故的同一个形状。

定时器回调内**全部异常都被吞掉并留痕**：从 `setInterval` 逃逸的异常会直接杀死宿主进程（`dsh-agent-cluster` 2026-09-14 的真实事故：消息到达 1 秒后 web 消失，轨迹里连一条错误都没留下）。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `comfyuiDir` | `E:/alice/comfyui` | ComfyUI 根目录（`main.py` 所在），也是磁盘余量的读取点 |
| `comfyuiPython` | `E:/alice/comfyui/.venv/Scripts/python.exe` | venv 的 python.exe |
| `comfyuiPort` | `8300` | HTTP 端口，也是 AMB MCP 的端口 |
| `spawnDetachedPath` | `.../spawn-detached.mjs` | 孤儿化启动器；空串 = 直接 spawn |
| `ambPollMs` | `20000` | 轮询间隔；`0` = 关掉提醒，只留工具 |
| `ambTargetSession` | `''` | 提醒投到哪个会话；空 = 自动选「最近有真实用户输入的顶层会话」 |

## 不做什么

- **不读不写 AMB 的任何文件与配置**。只通过它的 MCP 端点读一次 `get_situation`。
- **不改画布、不出图、不碰模型库**。那些是 AMB 的地盘，插件里一行都不该有。
- **不重复 AMB 的工具**。曾经有过 15 个工具（工作流发现、提交、队列、模型、显存、上传、模板、节点、日志……），其中 13 个是 AMB 已有能力的第二真源，2026-12-03 全部删除。

## 验证

```sh
npm test     # tsc 编译 + node --test
```

测试分两层：`tests/amb.test.mjs` 是纯函数套件（消息判据的四条分支、坏形状不抛），`tests/invariants.test.mjs` 是定位不变量（工具数、无第二真源、inject 声明、三处版本一致、孤儿化 spawn）。

## License

MIT
