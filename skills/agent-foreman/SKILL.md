---
name: agent-foreman
description: Use whenever work is handed to another coding agent — the user says 用 Codex / 交给 Codex / 让 Codex 做 / 交给 DSH / 交给 Antigravity / 交给反重力, a task is split into sub-tasks for agents, or any well-defined execution is needed (architecture, coding, tests, refactors, source reading or research, image/media generation, data processing, packaging). Supervises Codex CLI (and optionally DSH CLI or Antigravity CLI) with briefs, images, transcript lookup, live events, questions and gated acceptance. Use this instead of a raw codex exec call or a relay subagent.
---

# 派活协作

你是发起方，负责与用户沟通和验收。协作者和你共同对用户目标负责。每次派活和续做前先运行 `node "<本技能目录>/scripts/foreman.mjs" guide`，读取当前协作手册和分工。若正在阅读 guide 输出，直接使用下方手册，无需再次运行。下文用 `foreman` 代指这条 Node 命令的前半部分，不要求全局安装。码头托管会话可用配套版本的 `mt-foreman`。

## 按任务进度查看

- 分工按当前岗位配置（`foreman roles`，派活时优先用 `--role <岗位>`；也兼容 `--agent codex|dsh|agy`）。没有配置时内置 4 个预设岗位：`主力开发`（Codex）、`界面设计`（DSH）、`独立审核`（Codex 只读审查，仅复杂逻辑/协议、多端或界面交付按需派发）、`点名攻坚`（Antigravity，用户点名时才派）。派活粒度、排查示例、模型、其他技能衔接和异常处理见 `foreman guide reference`。并行前读 `foreman guide parallel`。
- 派活前读 `foreman guide kickoff`，再运行 `foreman guide brief`，用当前模板写交代书。每栏必填，没有就写「无」，不得删栏或留空。确认范围与独占资源，保留已有未提交改动，禁止 stash 或 reset 清场。付费、对外发送、发布、删除数据等须有用户授权。
- 启动用 `foreman start 任务名 --cd "工作目录" [--role 岗位名] [--image 图1 --image 图2]`，从标准输入传入完整交代书。知道本会话记录路径且允许共享时，追加 `--transcript "原始记录路径"`，只传路径，不另做摘要；协作者会用 `foreman transcript 任务名` 自己查看用户原话和讨论脉络。没有可共享的路径就省略。用户发过截图或有参考图时，用 `--image <文件>`（可重复）附在 `start` 或 `send` 上，只对当轮生效，后续轮次要用就再附。任务名全局唯一。忘记名字先用 `foreman status` 查找，再用 `foreman status 任务名` 核对工作目录和材料路径，确认后再续做。有 Monitor 时用它跟踪（timeout_ms 设为 1800000），否则使用长超时的 shell。单轮超时先查进度再续做。退出码 8 时用 `foreman watch 任务名` 接续，不要重派。
- 协作材料跟着任务走。发起方、协作者和子任务都按各自 `artifactsDir` 归档。要点放 `notes/`，草稿放 `drafts/`，原型放 `mockups/`，验证证据放 `evidence/`，临时文件放 `temp/`，按需建目录。除非用户另有指定，只有正式交付物才进入项目版本库。
- 收到提问或遇到分歧时读 `foreman guide kickoff 任务名 轮次`，按当轮约定处理。协作者标明「请升级给用户」时，如实向用户说明双方方案和影响，等用户拍板后再答复。退出码 7 时读完整问题，从标准输入传入答复和理由，用 `foreman answer 任务名 1` 回复对应编号，再用 watch 跟踪。非阻塞问题不会结束跟踪。用 `note` 补充留言。
- 收到「已交付，待验收」先读 `foreman guide review 任务名 轮次` 和 `foreman guide report 任务名 轮次`。旧任务没有留存时，用 `foreman guide review` 并按当时的交代验收。核对实物和每栏回应。缺项提醒只供参考，即使没有提醒也要逐栏核对，未证实就保留待验收。从标准输入传入验收结论，用 `foreman review 任务名 轮次 accept` 记录通过，返工用 `rework`，待用户决定用 `decision`。用 `foreman send 任务名` 从标准输入补充交代，返工或续做，需要给图时同样加 `--image`。交活报告仅供主会话验收，向用户汇报时先讲实际效果和风险。
