<h1 align="center">派活监工（Agent Foreman）</h1>

<p align="center">
  <strong>把偏科 AI 编成全能工程队：让任意 AI 像工头一样指挥 Codex / DSH / Antigravity</strong><br>
  主会话与协作者先对齐目标、按证据讨论分歧。交付后由主会话检查实物、补验并记录结论。
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <img alt="Platform: macOS" src="https://img.shields.io/badge/platform-macOS-000000?logo=apple&logoColor=white">
  <img alt="Node 22 or newer" src="https://img.shields.io/badge/node-%E2%89%A5%2022-339933?logo=node.js&logoColor=white">
  <a href="README.md">English</a>
</p>

单用任何一个顶级 AI 写代码都容易偏科：有的擅长聊产品、定方案和把关验收，有的擅长需求明确后的稳快编码，有的写前端更快、审美更好，有的创意与方案评审更强。直接裸调 `codex exec` 或官方 Skill 往往像寄平邮：黑屏二十分钟不知是卡死还是在生成、遇分歧没法举手提问、交回一句「已完成」也不知道它私下拿了哪些主意。

**派活监工（Agent Foreman）** 是一个独立开源的跨 Agent 协作技能。Claude Code、Codex、DSH、Antigravity 或任何能执行 shell 命令的 Coding Agent 都可以发起任务，跟踪进度、回答提问并验收成果。

## 默认分工与自由调度

默认开箱即用，同时**支持随时用自然语言改规则或临时点名派活**（例如直接说「这轮架构评审交给反重力」「这个页面直接让 DSH 做」「以后把 Codex 默认改成超快档」）：

| 角色 | 默认触发方式 | 默认模型与档位 | 擅长生态位 |
|---|---|---|---|
| **发起方（任意当前会话）** | 你的主会话 | 由你选择（Claude / Antigravity / Codex / DSH 等） | 理解意图、产品取舍、查清原因定方案、看实物验收 |
| **Codex** | 按职责自动派（主力） | `sol` 系列最新版 + 高档推理（桌面操作自动派 `terra` 子代理） | 方案定好后的编码落地、测试、重构、源码调研、数据处理、打包 |
| **DSH**（可选） | 按职责自动派 / **二次转包** | `deepseek-flash`（DeepSeek V4.1 Flash）+ 高档推理 | 前端 UI 设计、页面布局、视觉样式与界面组件实现 |
| **Antigravity**（可选） | 仅点名时派（`--agent agy`） | `gemini-pro-orchestrator`（可派并行子代理） | 深度咨询、创意发散、跨领域方案评审与并行调研 |

- **支持二次转包（带递归防套娃）**：把大任务派给 Codex 后，遇到前端 UI 部分，Codex 还能按约定自己拉子代理转包给 DSH 鲸鱼娘，干完自动交回整合；子代理直接读原始交代书，不靠转述，并通过递归深度保护（`MATOU_FOREMAN_DEPTH`）防止无限套娃。
- **不静默换模型**：指定模型（尤其是 Antigravity 点名模型）额度用完或不可用时直接失败并说明原因，由你决定改派给谁。

## 核心能力

- **活体监工 · 实时事件流**：执行者的每一步（跑了什么命令、读写了什么文件、阶段进度）都会实时推送一行事件。在支持 `Monitor` 的环境（如 Claude Code）里异步推送；在其他 Agent/终端里直接用长超时 shell 命令跟踪。
- **流量查假死与自动重试**：一段时间静默先提醒，再在同一会话内退避重试。macOS 上监督进程会用 `nettop` 检查网络流量，正在长时间生成吐字时不会被误判成卡死。
- **双向沟通**。协作者可以带着证据提出异议。阻塞提问用退出码 `7` 提醒主会话，用 `answer` 回复，用 `note` 补充信息。只有需要用户做决定时才打断用户。
- **协作手册**。双方围绕用户原意、实际场景和验收标准工作。独立版可将[默认手册](skills/agent-foreman/handbook.md)另存到 `~/.claude/agent-foreman/handbook.md`，自由编辑全文。所有项目从下一轮使用新内容，移走自定义文件即可恢复默认。用 `guide` 查看当前手册。将[开工与沟通](skills/agent-foreman/kickoff.md)和[交活与验收](skills/agent-foreman/review.md)分别另存到同一目录，保留文件名即可单独修改。
- **工作模板**。将 [交代书](skills/agent-foreman/brief-template.md) 或 [交活报告](skills/agent-foreman/report-template.md) 另存到同一目录，保留文件名即可单独修改。每栏必填，没有就写「无」。已发出的交代书不变。交活与验收使用同一轮开始时留存的报告模板。首次派活和交活时，程序会按模板标题提示疑似漏填或留空的栏目。自由文本和证据由主会话逐项核对。
- **交付和验收分开**。协作者说明产物、验证证据、取舍和缺口。主会话先看实物，能自己补验就直接验。关键结果还没证实时保留「待验收」。记录验收意见不调用模型，续做时手册和反馈会占用本轮输入。
- **并行推进与断点续跑**：内置多 worktree / 分支并行协作指引；监督进程与跟踪命令解耦，跟踪满 29 分钟退出码 `8` 交回时任务照常在后台跑，用 `watch` 随时重连。
- **配置持久化与即时生效**：支持 `~/.claude/agent-foreman/config.json` 配置默认执行者、模型、推理档位、判卡/单轮/等回答时限和重试次数，并支持通过 `MATOU_FOREMAN_ROLES_FILE` 读取生态位、各家独立模型/速度档与二次转包开关。

## 搭配 Matou（码头）终端工作台的增益体验

`agent-foreman` 完全独立、MIT 开源，在任何终端里都能单独使用。如果你同时使用原生终端工作台 [Matou（码头）](https://github.com/icesword0760/matou)：

- **码头内置命令**。配套版本的码头提供原生命令 `mt-foreman`。在「设置 → 派活 → 协作手册」里修改或恢复手册，不会覆盖独立版的个人文件。
- **底栏 HUD 实时监工**：每个外派任务实时投影到码头底栏 `Agents` 胶囊与悬停「子代理」卡片，直接看到任务名、模型、推理档位、速度档、当前动作与耗时。
- **可视化派活设置页**：在「设置 → 派活（岗位与职责）」里自由增删、改名、排序团队岗位（同一执行工具可绑定多个不同职责与模型的岗位，如「主力开发」+「独立审核」），提供主会话选人与协作者接活双视角实时预览，保存后对新开派活即时生效。

## 环境要求

- Node.js 22 或更新
- 至少一个已登录的执行者 CLI（推荐 [Codex CLI](https://github.com/openai/codex)）
- macOS：开发与测试基于 macOS；按网络流量（`nettop`）判断模型是否真在生成的功能仅支持 macOS
- 可选：`dsh` CLI（用于前端 UI 自动派发与二次转包）
- 可选：`agy`（Antigravity）CLI（用于点名派发的深度咨询与方案评审）
- 任意支持 shell / Skill 的主控 Agent（如 [Claude Code](https://claude.com/claude-code)、Codex、DSH、Antigravity 等）

## 安装

作为 Claude Code 插件安装：

```
/plugin marketplace add icesword0760/agent-foreman
/plugin install agent-foreman@agent-foreman
```

或者手动复制到技能目录（适用于 Claude Code 或其他兼容 Agent）：

```bash
git clone https://github.com/icesword0760/agent-foreman.git
cp -R agent-foreman/skills/agent-foreman ~/.claude/skills/
```

## 使用方式

直接用自然语言告诉当前主控 Agent 把活派出去，例如：
- 「把购物车结算逻辑和兼容测试交给 Codex，遇到前端抽屉转包给 DSH」
- 「这个架构方案先点名让反重力评审一下」
- 「以后默认把 Codex 切到超快档」

想让主控 Agent 默认走这套流程，可以在你的规则文件（如 `CLAUDE.md` / `AGENTS.md`）里加一句：

```
要把工作交给 Codex，或拆成子任务交给其他 agent 时，先加载 agent-foreman 技能，按其中流程执行。
```

常用命令（在 `skills/agent-foreman/scripts/foreman.mjs`，Matou 托管终端内直接用 `mt-foreman`）：

| 命令 | 作用 |
|---|---|
| `start <task> --cd <目录>` | 启动新任务，交代书从标准输入或 `--brief <文件>` 读取（支持 `--role <岗位>` 按岗位自动带入工具/模型/职责，也兼容 `--agent codex\|dsh\|agy`；`--transcript <文件>` 共享发起会话记录，`--image <文件>` 可重复附图） |
| `review <task> <轮次> accept/rework/decision` | 从标准输入或 `--message <文件>` 读取依据，记录通过、返工或待用户决策 |
| `send <task>` | 在原会话继续，自动带上上一轮的验收反馈（`--image <文件>` 只对当轮生效） |
| `watch <task>` | 重新接上实时事件流 |
| `answer <task> [n]` / `note <task>` | 回答退出码 7 提问 / 发送中途纠偏留言 |
| `transcript <task> [--last N\|--all]` | 协作者用：从 `--transcript` 传入的记录里查看用户原话、附图路径和主会话回复，过滤工具输出，密钥打码 |
| `status <task>` / `stop <task>` | 查看状态 / 停止并清理 |
| `roles` | 查看当前生效的岗位清单（支持 v2 多岗位配置与旧版 v1 配置）、绑定工具、默认模型与职责 |
| `guide <kickoff\|brief\|report\|review\|parallel\|reference>` | 按需查看开工与沟通、交代书、交活报告、验收步骤、并行指引或命令参考 |
| `guide report <任务名> <轮次>` | 将 report 换成 kickoff、review 或保留 report，取回本轮沟通规则、验收规则或报告模板 |
| `models` | 查看模型别名当前解析到的具体型号 |

新任务的交代书、问答、草稿、原型、证据和交活报告放在项目根目录 `.agent-foreman/<任务名>/`，通过 Git 本地规则忽略。只有正式交付物进入项目版本库。任务索引在 `~/.agent-foreman/runs/`，旧任务留在原处。用 `status` 找任务，再用 `status <任务名>` 查看材料路径。完整选项、事件符号和退出码见 [`reference.md`](skills/agent-foreman/reference.md)。

## 安全：务必先读

默认情况下 Codex **不开沙箱、不弹审批**（`danger-full-access`，审批策略 `never`），以便正常执行 `git add`、启动开发服务器、打开浏览器、调用 MCP 工具。这也意味着**能拦住付费、对外、不可逆操作的只有交代书**：每份交代书的「必须先问的地方」都应明确列出这类操作；监督进程附加的运行约定默认禁止 `git push`，只有交代书明确要求时才允许提交。不该碰工作目录以外文件的任务，请加 `--sandbox`。

## 语言

技能说明、交代书模板，以及监督进程发出的事件和运行约定均为中文。主流模型都能正常理解，你可以用任何语言和主控 Agent 对话，看到的事件行是中文。

## 测试

```bash
node --test skills/agent-foreman/tests/*.test.mjs
```

测试使用本地 mock 的 `codex`、`dsh` 和 `agy` 可执行文件，无需联网或登录账号。

## 许可证

MIT

## 维护默认规则

在独立仓库根目录运行 `node tools/sync-matou.mjs ../matou` 核对默认手册、开工与沟通、交代书、交活报告、验收步骤和并行说明。加 `--write` 从码头源码更新这六份文件。两个版本的命令、运行逻辑和技能入口分别维护，个人配置不参与同步。
