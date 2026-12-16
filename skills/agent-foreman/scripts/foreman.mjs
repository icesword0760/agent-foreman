#!/usr/bin/env node
// Supervised agent CLI runner. Usage and rules: ../SKILL.md
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const SCRIPT = fileURLToPath(import.meta.url);
const DEFAULT_RUNS = path.join(os.homedir(), '.agent-foreman', 'runs');
const RUNS = path.resolve(process.env.FOREMAN_RUN_DIR || DEFAULT_RUNS);
const LEGACY_RUNS = RUNS === DEFAULT_RUNS ? path.join(os.homedir(), '.claude', 'agent-foreman', 'runs') : null;
const roots = LEGACY_RUNS ? [RUNS, LEGACY_RUNS] : [RUNS];
const SKILL_DIR = path.resolve(path.dirname(SCRIPT), '..');
const CONFIG = path.join(path.dirname(LEGACY_RUNS || RUNS), 'config.json');
const CODEX_BIN = process.env.CODEX_BIN || 'codex';
const DSH_BIN = process.env.DSH_BIN || 'dsh';
const AGY_BIN = process.env.AGY_BIN || 'agy';
const AGY_RESULT_EXIT_MS = Number(process.env.FOREMAN_AGY_RESULT_EXIT_MS) || 10_000;
const AGY_QUOTA = /RESOURCE_EXHAUSTED|quota|Resets in|额度/i;
const AGY_SERIES = ['hydrogen', 'argon', 'carbon', 'neon', 'flash'];
const AGY_EFFORT_FAMILIES = ['claude-opus-5-5', 'claude-sonnet-5-5'];
const AGENT_IDS = ['codex', 'dsh', 'agy'];
const CODEX_SPEEDS = ['default', 'fast', 'ultrafast', 'priority', 'flex'];
const AGENT_DISPLAY_NAMES = { codex: 'Codex', dsh: 'DSH', agy: 'Antigravity（反重力）' };
const EFFORT_LABELS_ZH = { off: '关闭', none: '无', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' };
const SPEED_LABELS_ZH = { fast: '快速', ultrafast: '超快', priority: '优先', flex: '弹性' };
const BUILTIN_PRESET_ROLES = [
  {
    id: 'dev',
    presetKey: 'dev',
    name: '主力开发',
    enabled: true,
    mode: 'auto',
    agent: 'codex',
    model: 'sol',
    effort: 'high',
    speed: 'default',
    role: '方案定好后的后端、架构与功能落地：细节设计、编码与测试、重构、源码阅读与调研、数据处理与打包；涉及点击软件界面或操作桌面时，按运行说明派界面操作子代理完成。',
  },
  {
    id: 'ui',
    presetKey: 'ui',
    name: '界面设计',
    enabled: true,
    mode: 'auto',
    agent: 'dsh',
    model: 'deepseek-flash',
    effort: 'high',
    role: '前端与原生界面的视觉设计与实现：页面与组件的布局、样式、交互状态与 1:1 确认稿还原。须完整阅读设计稿结构与样式并核对真实渲染画面，保留既有未变更的控件与交互，不把内部工程术语写成界面文案。',
  },
  {
    id: 'review',
    presetKey: 'review',
    name: '独立审核',
    enabled: true,
    mode: 'auto',
    agent: 'codex',
    model: 'astra',
    effort: 'high',
    speed: 'default',
    role: '仅在复杂逻辑/协议改动、多端对齐或界面交互交付时按需派发（简单小改动不派）；只读审查，不直接改业务代码。对照用户原话、确认稿与真实运行产物挑刺：逻辑改动专查边界反例与存量回归；界面与多端改动不看原执行者自测报告，站普通用户视角逐端核对画面一致性、既有功能完整性与文案可读性。',
  },
  {
    id: 'agy',
    presetKey: 'agy',
    name: '点名攻坚',
    enabled: true,
    mode: 'explicit',
    agent: 'agy',
    model: 'gemini-pro-orchestrator',
    effort: 'high',
    role: '用户点名时接手复杂调研、跨模块攻坚或独立第二视角复核（选 Orchestrator 模型时可自派内部子代理并行推进；额度耗尽或型号不可用时直接停下汇报，不自动换人）。',
  },
];

const DEFAULTS = { askWaitMin: 10, model: 'sol', effort: 'high', idleMin: 10, warnMin: 3, maxMin: 45, retries: 3, backoffMin: [2, 5, 10] };
const validMinutes = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 600;
const validRetries = (value) => Number.isInteger(value) && value >= 0 && value <= 5;
const SUPERVISION_FIELDS = ['idleMin', 'maxMin', 'askWaitMin', 'retries'];

function readDefaultsConfig() {
  const result = { path: CONFIG, exists: fs.existsSync(CONFIG), defaults: {}, ignored: [] };
  const ignore = (field, value) => result.ignored.push(`已忽略：${field}=${JSON.stringify(value) ?? 'undefined'}`);
  if (!result.exists) return result;
  let config;
  try { config = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); }
  catch { ignore('config', '无法读取或不是合法 JSON'); return result; }
  if (config?.version !== 1) { ignore('version', config?.version); return result; }
  if (!config.defaults || typeof config.defaults !== 'object' || Array.isArray(config.defaults)) {
    ignore('defaults', config.defaults);
    return result;
  }
  const validators = {
    agent: (value) => AGENT_IDS.includes(value),
    model: (value) => typeof value === 'string' && value.length > 0 && value.length <= 64 && !/\s/u.test(value),
    effort: (value) => ['low', 'medium', 'high', 'xhigh'].includes(value),
    idleMin: validMinutes, maxMin: validMinutes, askWaitMin: validMinutes,
    retries: validRetries,
  };
  for (const [field, value] of Object.entries(config.defaults)) {
    if (Object.hasOwn(validators, field) && validators[field](value)) result.defaults[field] = value;
    else ignore(field, value);
  }
  return result;
}

function defaultAgentParams(agent) {
  if (agent === 'dsh') return { model: 'deepseek-flash', effort: 'high', speed: undefined };
  if (agent === 'agy') return { model: 'gemini-pro-orchestrator', effort: 'high', speed: undefined };
  return { model: 'sol', effort: 'high', speed: 'default' };
}

function normalizeV2Role(item, index) {
  if (!item || typeof item !== 'object') return null;
  const agent = AGENT_IDS.includes(item.agent) ? item.agent : 'codex';
  const def = defaultAgentParams(agent);
  const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `role-${index + 1}`;
  const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
  const model = typeof item.model === 'string' && item.model.trim() ? item.model.trim() : def.model;
  const effort = typeof item.effort === 'string' && item.effort.trim() ? item.effort.trim() : def.effort;
  const speed = agent === 'codex'
    ? (typeof item.speed === 'string' && item.speed.trim() ? item.speed.trim() : 'default')
    : undefined;
  const role = typeof item.role === 'string' ? item.role.replace(/\r\n?/g, '\n').trim() : '';
  return {
    id,
    presetKey: typeof item.presetKey === 'string' && item.presetKey.trim() ? item.presetKey.trim() : undefined,
    name,
    enabled: item.enabled !== false,
    mode: item.mode === 'explicit' ? 'explicit' : 'auto',
    agent,
    model,
    effort,
    ...(speed != null ? { speed } : {}),
    role,
  };
}

function findRoleInList(list, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q || !Array.isArray(list)) return null;
  return list.find((r) => r.id.toLowerCase() === q || (r.name && r.name.toLowerCase() === q)) || null;
}

function defaultV2Role(roles) {
  if (!roles?.roles?.length) return null;
  return roles.roles.find((r) => r.enabled && r.id === roles.defaultRole)
    || roles.roles.find((r) => r.enabled)
    || null;
}

function findV2RoleForAgent(roles, agent) {
  if (!roles?.roles?.length) return null;
  const fallback = defaultV2Role(roles);
  if (fallback && fallback.agent === agent) return fallback;
  return roles.roles.find((r) => r.enabled && r.agent === agent && r.mode === 'auto')
    || roles.roles.find((r) => r.enabled && r.agent === agent)
    || null;
}

function readMatouRolesConfig(legacyAgent) {
  const file = process.env.MATOU_FOREMAN_ROLES_FILE;
  if (!file) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.version === 2 && Array.isArray(parsed.roles)) {
      const normalizedRoles = parsed.roles.map(normalizeV2Role).filter(Boolean);
      const list = normalizedRoles.length ? normalizedRoles : BUILTIN_PRESET_ROLES.map((r) => ({ ...r }));
      const fallback = list.find((r) => r.enabled && r.id === parsed.defaultRole)
        || list.find((r) => r.enabled && r.agent === parsed.defaultAgent)
        || list.find((r) => r.enabled);
      const roles = {
        version: 2,
        path: file,
        allowSubDispatch: parsed.allowSubDispatch === true,
        roles: list,
        agents: [],
        defaultRole: fallback?.id ?? 'dev',
        defaultAgent: fallback?.agent ?? 'codex',
      };
      for (const key of SUPERVISION_FIELDS) {
        const validate = key === 'retries' ? validRetries : validMinutes;
        if (validate(parsed[key])) roles[key] = parsed[key];
      }
      return roles;
    }
    if (parsed.version !== 1 || !Array.isArray(parsed.agents)) return null;
    const agents = parsed.agents.filter((item) => item && typeof item.id === 'string' && item.id.trim());
    const enabled = (id) => {
      const agent = agents.find((entry) => entry.id === id);
      return agent && agent.enabled !== false;
    };
    const roles = {
      version: 1,
      path: file,
      allowSubDispatch: parsed.allowSubDispatch !== false,
      agents,
    };
    // Older roles files defer to a saved external default Agent.
    if (Object.hasOwn(parsed, 'defaultAgent') || !legacyAgent) {
      roles.defaultAgent = AGENT_IDS.includes(parsed.defaultAgent) && enabled(parsed.defaultAgent)
        ? parsed.defaultAgent : AGENT_IDS.find(enabled) ?? 'codex';
    }
    for (const key of SUPERVISION_FIELDS) {
      const validate = key === 'retries' ? validRetries : validMinutes;
      if (validate(parsed[key])) roles[key] = parsed[key];
    }
    return roles;
  } catch {
    return null;
  }
}

function formatMatouRolesMarkdown(roles, defaultAgent = 'codex') {
  if (!roles) return '';
  const names = AGENT_DISPLAY_NAMES;
  const efforts = EFFORT_LABELS_ZH;
  const speeds = SPEED_LABELS_ZH;
  if (roles.version === 2) {
    const enabled = roles.roles.filter((r) => r.enabled);
    const disabled = roles.roles.filter((r) => !r.enabled);
    const fallback = defaultV2Role(roles);
    const lines = ['## 当前派活岗位配置（以用户在 Matou 设置页保存为准）', ''];
    if (fallback) {
      const agentLabel = Object.hasOwn(names, fallback.agent) ? names[fallback.agent] : fallback.agent;
      lines.push(`- **默认兜底岗位**：${fallback.name}（${agentLabel}）`);
    }
    for (const r of enabled) {
      const agentLabel = Object.hasOwn(names, r.agent) ? names[r.agent] : r.agent;
      const tag = fallback && r.id === fallback.id ? '默认兜底主力' : (r.mode === 'explicit' ? '仅点名时派' : '按职责自动派');
      const model = typeof r.model === 'string' ? r.model : '';
      const effortFixed = r.agent === 'agy' && /orchestrator/i.test(model);
      const suffix = r.agent === 'agy' ? /-(low|medium|high|xhigh)$/i.exec(model)?.[1].toLowerCase() : null;
      const effort = suffix || (typeof r.effort === 'string' ? r.effort : '');
      const speed = r.agent === 'codex' && typeof r.speed === 'string' && r.speed !== 'default' ? r.speed : '';
      const specs = [
        `工具: ${agentLabel}`,
        model ? `模型: ${model}` : null,
        effortFixed ? '无推理档位' : (effort ? `推理: ${Object.hasOwn(efforts, effort) ? efforts[effort] : effort}` : null),
        speed ? `速度: ${Object.hasOwn(speeds, speed) ? speeds[speed] : speed}` : null,
      ].filter(Boolean).join(' · ');
      const roleText = String(r.role || '').replace(/\r\n?/g, '\n').trim().replace(/\n/g, '\n  ');
      lines.push(`- **${r.name}**（\`--role ${r.name}\` | ${tag} | ${specs}）：${roleText || '按岗位名称执行。'}`);
    }
    if (disabled.length) {
      lines.push(`- **已停用岗位（禁止派发）**：${disabled.map((r) => r.name).join('、')}`);
    }
    lines.push('- **二次转包策略**：已关闭（所有协作者禁止二次转包，只允许顶层主会话派活；Orchestrator 模型内部自带的并行子代理不受影响）');
    lines.push('- 派活时用 `foreman start <任务名> --role <岗位名> --cd <目录>`，不要显式传 `--speed`、`--model` 或 `--effort`；这些配置与岗位职责由 `foreman` 按所选岗位自动带入。');
    return lines.join('\n');
  }
  const enabled = roles.agents.filter((a) => a.enabled !== false);
  const disabled = roles.agents.filter((a) => a.enabled === false);
  const lines = ['## 用户自定义 Agent 生态位与默认配置（以本节为准）', ''];
  for (const a of enabled) {
    const label = Object.hasOwn(names, a.id) ? names[a.id] : a.id;
    const tag = a.id === defaultAgent ? '默认兜底主力' : (a.mode === 'explicit' ? '仅点名时派' : '按职责自动派');
    const model = typeof a.model === 'string' ? a.model : '';
    const effortFixed = a.id === 'agy' && /orchestrator/i.test(model);
    const suffix = a.id === 'agy' ? /-(low|medium|high|xhigh)$/i.exec(model)?.[1].toLowerCase() : null;
    const effort = suffix || (typeof a.effort === 'string' ? a.effort : '');
    const speed = a.id === 'codex' && typeof a.speed === 'string' && a.speed !== 'default' ? a.speed : '';
    const specs = [
      model ? `模型: ${model}` : null,
      effortFixed ? '无推理档位' : (effort ? `推理: ${Object.hasOwn(efforts, effort) ? efforts[effort] : effort}` : null),
      speed ? `速度: ${Object.hasOwn(speeds, speed) ? speeds[speed] : speed}` : null,
    ].filter(Boolean).join(' · ');
    const role = typeof a.role === 'object' ? '' : a.role;
    const roleText = String(role || '').replace(/\r\n?/g, '\n').trim().replace(/\n/g, '\n  ');
    lines.push(`- **${label}**（${tag}${specs ? ` | ${specs}` : ''}）：${roleText || '按默认职责执行。'}`);
  }
  if (disabled.length) {
    lines.push(`- **已停用（禁止派活）**：${disabled.map((a) => Object.hasOwn(names, a.id) ? names[a.id] : a.id).join('、')}`);
  }
  const autoPeers = enabled.filter((a) => a.mode === 'auto').map((a) => Object.hasOwn(names, a.id) ? names[a.id] : a.id);
  if (!roles.allowSubDispatch) {
    lines.push('- **二次转包策略**：已关闭（所有执行者禁止二次转包，只允许顶层监工派活；Orchestrator 模型内部自带的并行子代理不受影响）');
  } else if (enabled.length < 2 || autoPeers.length === 0) {
    lines.push('- **二次转包策略**：当前无可转派协作者（需至少启用两个执行者且目标协作者处于「按职责自动派」，当前仅由顶层监工直接派活）');
  } else {
    lines.push(`- **二次转包策略**：允许当前执行者遇到其他「启用 + 按职责自动派」协作者（${autoPeers.join('、')}）职责范围内的子任务时，跨执行者转派 1 层子任务`);
  }
  return lines.join('\n');
}

function formatWorkerRoleSection(state) {
  const name = String(state.roleName || '').trim();
  const text = String(state.roleText || '').replace(/\r\n?/g, '\n').trim();
  if (!name && !text) return '';
  const agent = state.agent || 'codex';
  const agentLabel = Object.hasOwn(AGENT_DISPLAY_NAMES, agent) ? AGENT_DISPLAY_NAMES[agent] : agent;
  const model = String(state.options?.model || '').trim();
  const effortFixed = agent === 'agy' && /orchestrator/i.test(model);
  const effort = effortFixed ? '' : (displayEffort(state) || '');
  const parts = [
    agentLabel,
    model || null,
    effort ? (Object.hasOwn(EFFORT_LABELS_ZH, effort) ? EFFORT_LABELS_ZH[effort] : effort) : null,
  ].filter(Boolean);
  let out = `\n## 本轮担任岗位：${name || '协作者'}（由 ${parts.join(' · ')} 执行）\n`;
  if (text) out += `- 岗位职责与准则：${text}\n`;
  return out;
}

function isAutoDispatchRole(role) {
  return Boolean(role && role.enabled !== false && role.mode === 'auto');
}

function configuredSubDispatchPeers(roles, agent) {
  if (!roles.allowSubDispatch || roles.version === 2) return [];
  return AGENT_IDS.filter((id) => id !== agent)
    .map((id) => roles.agents.find((role) => role.id === id))
    .filter(isAutoDispatchRole)
    .map(({ id, role }) => ({
      id,
      name: agentName({ agent: id }),
      role: typeof role === 'string' ? role.replace(/\r\n?/g, '\n').trim().replace(/\n/g, '\n  ') : '',
    }));
}

function codexRoleSpeed(role) {
  return typeof role?.speed === 'string' ? role.speed.trim() || undefined : undefined;
}

function configuredDefaults(defaults, agent, ignored = [], roles = null, selectedRole = null) {
  const { agent: _agent, model, ...rest } = defaults;
  const agentRole = selectedRole
    || (roles?.version === 2 ? findV2RoleForAgent(roles, agent) : roles?.agents?.find((a) => a.id === agent));
  if (agent === 'dsh' && ['medium', 'xhigh'].includes(rest.effort)) {
    ignored.push(`已忽略：effort=${JSON.stringify(rest.effort)}（DSH 不支持，使用内置 high）`);
    delete rest.effort;
  }
  const resolved = { ...DEFAULTS,
    ...(agent === 'dsh' ? { model: 'deepseek-flash' } : agent === 'agy' ? { model: 'gemini-pro-orchestrator' } : {}),
    ...rest, ...(model != null && agent !== 'dsh' ? { model } : {}) };
  for (const key of SUPERVISION_FIELDS) if (roles?.[key] != null) resolved[key] = roles[key];
  if (agentRole) {
    if (typeof agentRole.model === 'string' && agentRole.model.trim()) resolved.model = agentRole.model.trim();
    if (typeof agentRole.effort === 'string' && agentRole.effort.trim()) {
      const ok = agent === 'dsh'
        ? ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(agentRole.effort)
        : ['low', 'medium', 'high', 'xhigh'].includes(agentRole.effort);
      if (ok) resolved.effort = agentRole.effort;
    }
    const speed = agent === 'codex' ? codexRoleSpeed(agentRole) : undefined;
    if (speed) resolved.serviceTier = speed;
  }
  return resolved;
}

const POLL_MS = Number(process.env.FOREMAN_POLL_MS) || 15_000;
const FATAL = /\b40[13]\b|unauthori[sz]ed|not logged in|please (log|sign) in|invalid api key|sandbox.*denied/i;
const RETRYABLE = /capacity|\b429\b|\b5\d\d\b|overloaded|rate.?limit|reconnect|stream disconnected|timed? ?out|AI 专线|ECONN|ETIMEDOUT|network|connection/i;

const usage = `Usage:
  mt-foreman guide [kickoff|brief|report|review|parallel|reference]
  mt-foreman guide <kickoff|report|review> <task> <round>
  mt-foreman roles
  mt-foreman config  (outside Matou: node scripts/foreman.mjs config)
  mt-foreman models [--model M] [--effort E] [--refresh-models]
  mt-foreman start  商城-购物车-01 --cd <dir> [--role <岗位>] [--brief <file>] [options]
  mt-foreman send   商城-购物车-01 [--message <file>] [options] (resume is an alias)
  mt-foreman review 商城-购物车-01 <round> accept|rework|decision [--message <file>]
  mt-foreman watch  商城-购物车-01
  mt-foreman status [商城-购物车-01]
  mt-foreman stop   商城-购物车-01
  mt-foreman ask    商城-购物车-01 [--no-wait] [--wait-min N] (执行者; question from stdin)
  mt-foreman inbox  商城-购物车-01 (执行者)
  mt-foreman transcript 商城-购物车-01 [--last N | --all] (执行者; 查看发起会话的用户原话)
  mt-foreman answer 商城-购物车-01 [n] (监工; answer from stdin)
  mt-foreman note   商城-购物车-01 (监工; note from stdin)
(独立版使用 node scripts/foreman.mjs，码头内使用配套版本的 mt-foreman)
Omit --brief / --message to read the prompt from stdin.
会加载用户的 Codex 配置（MCP、插件、记忆等）。
配置里有自定义指令文件时拒绝派活。
Exit code 7: Codex 正在等回答。
Exit code 8: 跟踪到期，任务继续运行。
Options:
  默认值可写在 ${CONFIG}，命令行参数优先。
  FOREMAN_RUN_DIR selects a custom, self-contained run directory.
  --transcript <file> (start only, optional original conversation; workers read it with transcript)
  --image <file> (start/send/resume, repeatable; attached to this round only)
  --role <岗位名或ID> (start；优先按岗位配置自动带入工具、模型、档位与岗位职责)
  --agent codex|dsh|agy (codex; start). DSH_BIN / AGY_BIN override dsh / agy from PATH.
  agy defaults: --model gemini-pro-orchestrator (fixed; no effort levels).
  --model hydrogen|argon|carbon|neon|flash picks the newest at --effort low|medium|high|xhigh (high).
  --model claude-opus-5-5|claude-sonnet-5-5 picks a family model at the requested effort.
  --speed default|fast|ultrafast|priority|flex (Codex; start/send/resume)
  --ask-wait-min N (10; start/send)
  --no-watch  --watch-min N (29)  --warn-min N (3)
  --model M (sol；系列最新版，可选 best/astra/sol/terra/luna 或型号)  --effort E (high)  --idle-min N (10)  --max-min N (45)
  --refresh-models (start/models；忽略 24 小时缓存，重新解析)
  --retries N (3)  --backoff 2,5,10  --add-dir D (repeatable)  --network  --no-project-doc
  --sandbox  (workspace-write; use --network / --add-dir to extend access)
  --full-access  (no sandbox; default for new tasks, accepted for compatibility. Out-of-scope git changes are reported after each turn)
  send/resume preserve existing access unless --full-access or --sandbox is specified.`;

function parseArgs(argv) {
  const [cmd] = argv;
  if (cmd === 'review') {
    const [, task, round, verdict, flag, file] = argv;
    if (!/^[1-9]\d*$/.test(round) || !Object.hasOwn(reviewLabels, verdict)
      || !(argv.length === 4 || (argv.length === 6 && flag === '--message' && file))) throw new Error(usage);
    return { cmd, task, opts: { round: Number(round), verdict, message: file } };
  }
  if (cmd === 'guide') {
    const topic = argv[1];
    if (['kickoff', 'report', 'review'].includes(topic) && argv.length === 4 && /^[1-9]\d*$/.test(argv[3]) && Number.isSafeInteger(Number(argv[3]))) {
      return { cmd: 'guideForTurn', task: argv[2], opts: { topic, round: Number(argv[3]) } };
    }
    if (argv.length > 2 || (topic != null && !['kickoff', 'brief', 'report', 'review', 'parallel', 'reference'].includes(topic))) {
      throw new Error(usage);
    }
    return { cmd, task: topic, opts: { addDirs: [] } };
  }
  if (cmd === 'transcript') {
    const [, task, ...rest] = argv;
    if (rest.length === 0) return { cmd, task, opts: {} };
    if (rest.length === 1 && rest[0] === '--all') return { cmd, task, opts: { all: true } };
    if (rest.length === 2 && rest[0] === '--last' && /^[1-9]\d*$/.test(rest[1])) return { cmd, task, opts: { last: Number(rest[1]) } };
    throw new Error(usage);
  }
  if (cmd === 'roles') {
    if (argv.length > 1) throw new Error(usage);
    return { cmd, task: undefined, opts: { addDirs: [] } };
  }
  const task = ['models', 'config'].includes(cmd) ? undefined : argv[1];
  const rest = argv.slice(['models', 'config'].includes(cmd) ? 1 : 2);
  const opts = { addDirs: [] };
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i];
    const next = () => { if (!rest[i + 1] || rest[i + 1].startsWith('--')) throw new Error(usage); return rest[++i]; };
    if (cmd === 'answer' && /^\d+$/.test(key) && opts.number == null) { opts.number = Number(key); continue; }
    switch (key) {
      case '--refresh-models':
        if (!['start', 'models'].includes(cmd)) throw new Error(usage);
        opts.refreshModels = true; break;
      case '--no-wait': opts.noWait = true; break;
      case '--wait-min': opts.waitMin = Number(next()); break;
      case '--ask-wait-min': opts.askWaitMin = Number(next()); break;
      case '--cd': opts.cd = path.resolve(next()); break;
      case '--transcript':
        if (cmd !== 'start') throw new Error(usage);
        opts.transcript = path.resolve(next());
        if (!fs.statSync(opts.transcript).isFile()) throw new Error('原始记录必须是文件');
        break;
      case '--image': {
        if (!['start', 'send', 'resume'].includes(cmd)) throw new Error(usage);
        // Checked here so a bad path never creates or touches task state.
        const image = physicalPath(path.resolve(next()));
        try {
          if (!fs.statSync(image).isFile()) throw new Error('not a file');
          fs.accessSync(image, fs.constants.R_OK);
        } catch { throw new Error(`图片文件不存在或不可读：${image}`); }
        (opts.images ??= []).push(image);
        break;
      }
      case '--brief': opts.brief = path.resolve(next()); break;
      case '--message': opts.message = path.resolve(next()); break;
      case '--agent': opts.agent = next(); break;
      case '--role': {
        if (!['start', 'send', 'resume'].includes(cmd)) throw new Error(usage);
        const value = next().trim();
        if (!value || value.includes('\0')) throw new Error('无效的 --role');
        opts.role = value;
        break;
      }
      case '--model': opts.model = next(); break;
      case '--effort': opts.effort = next(); break;
      case '--speed':
        if (!['start', 'send', 'resume'].includes(cmd)) throw new Error(usage);
        opts.speed = next();
        if (!CODEX_SPEEDS.includes(opts.speed)) throw new Error(usage);
        break;
      case '--_stop':
        if (cmd !== '_supervise') throw new Error(usage);
        opts.internalStop = true; break;
      case '--watch-min': opts.watchMin = Number(next()); break;
      case '--no-watch': opts.noWatch = true; break;
      case '--warn-min': opts.warnMin = Number(next()); break;
      case '--idle-min': opts.idleMin = Number(next()); break;
      case '--max-min': opts.maxMin = Number(next()); break;
      case '--retries': opts.retries = Number(next()); break;
      case '--backoff': opts.backoffMin = next().split(',').map(Number); break;
      case '--add-dir': opts.addDirs.push(path.resolve(next())); break;
      case '--network': opts.network = true; break;
      case '--no-project-doc': opts.noProjectDoc = true; break;
      case '--full-access': opts.fullAccess = true; break;
      case '--sandbox': opts.fullAccess = false; break;
      default: throw new Error(`Unknown option ${key}\n${usage}`);
    }
  }
  for (const key of ['idleMin', 'maxMin', 'warnMin', 'askWaitMin', 'waitMin', 'watchMin']) {
    if (opts[key] != null && (!Number.isFinite(opts[key]) || opts[key] <= 0)) throw new Error(usage);
  }
  if (opts.retries != null && (!Number.isInteger(opts.retries) || opts.retries < 0)) throw new Error(usage);
  if (opts.agent != null && !['codex', 'dsh', 'agy'].includes(opts.agent)) throw new Error('--agent must be codex, dsh or agy');
  if (opts.backoffMin?.some((n) => !Number.isFinite(n) || n < 0)) throw new Error(usage);
  return { cmd, task, opts };
}

// Each invocation targets one task. Resolve it once, before dispatching any command.
let selectedRoot = RUNS;
let artifactsDir;
const runDir = (task) => path.join(selectedRoot, task);
const artifactFolder = (task, kind) => artifactsDir ? path.join(artifactsDir, kind) : runDir(task);
function selectTask(task) {
  if (LEGACY_RUNS && fs.existsSync(path.join(LEGACY_RUNS, task, 'state.json'))) {
    if (fs.existsSync(statePath(task))) throw new Error(`新旧目录中都有任务 ${task}，请用 FOREMAN_RUN_DIR 指定目录`);
    selectedRoot = LEGACY_RUNS;
  }
  artifactsDir = readJSON(statePath(task))?.artifactsDir;
}

function ignoreMaterials(root) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (git('ls-files', '--', '.agent-foreman')) throw new Error('.agent-foreman 已被 Git 跟踪，未写入协作材料');
  try { git('check-ignore', '-q', '--', '.agent-foreman/'); return; }
  catch (err) { if (err.status !== 1) throw err; }
  const exclude = path.resolve(root, git('rev-parse', '--git-path', 'info/exclude').trimEnd());
  if (fs.lstatSync(exclude, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Git 本地忽略文件是符号链接');
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.appendFileSync(exclude, '\n/.agent-foreman/\n');
  git('check-ignore', '-q', '--', '.agent-foreman/');
}

function prepareMaterials(state, start) {
  const { task, options } = state;
  if (start && RUNS === DEFAULT_RUNS) {
    if (!options.gitRoot) {
      for (let dir = options.cd; dir !== path.dirname(dir); dir = path.dirname(dir)) {
        if (fs.existsSync(path.join(dir, '.git'))) throw new Error('检测到 Git 仓库但无法确定根目录，未写入协作材料');
      }
    }
    state.artifactsDir = path.join(options.gitRoot || options.cd, '.agent-foreman', task);
  }
  artifactsDir = state.artifactsDir;
  if (!artifactsDir) return fs.mkdirSync(path.join(runDir(task), 'logs'), { recursive: true });
  const parent = path.dirname(artifactsDir);
  for (const dir of [parent, artifactsDir]) {
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`协作目录不能是符号链接：${dir}`);
  }
  if (!start && !fs.statSync(artifactsDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`找不到原任务材料，请先恢复目录：${artifactsDir}`);
  }
  if (options.gitRoot) ignoreMaterials(options.gitRoot);
  if (start) {
    fs.mkdirSync(parent, { recursive: true });
    fs.mkdirSync(artifactsDir);
  }
  for (const kind of ['briefs', 'logs', 'reports']) {
    const dir = artifactFolder(task, kind);
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`协作目录不能是符号链接：${dir}`);
    fs.mkdirSync(dir, { recursive: true });
  }
}

const statePath = (task) => path.join(runDir(task), 'state.json');
const loadState = (task) => JSON.parse(fs.readFileSync(statePath(task), 'utf8'));
const now = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`[foreman ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`);

let publishAgentStatus = false;
let crashHandler;
let lastAgentStatus;
const agentName = (state) => ({ dsh: 'DSH', agy: 'Antigravity' }[state.agent] || 'Codex');
const networkNote = (state) => state.networkSampling ? '（网络也没有数据）' : '';
const quietDuration = (ms) => ms < 60_000 ? `${Math.floor(ms / 1000)} 秒` : `${Math.floor(ms / 60_000)} 分钟`;

function resolveCodexServiceTier(options, env = process.env) {
  if (options.speedOverride) return options.speedOverride;
  const envTier = typeof env?.CODEX_SERVICE_TIER === 'string' ? env.CODEX_SERVICE_TIER.trim() : '';
  if (envTier && envTier !== 'default') return envTier;
  return options.serviceTier && options.serviceTier !== 'default' ? options.serviceTier : 'default';
}

function displayEffort(state) {
  return state.agent === 'agy' ? /-(low|medium|high|xhigh)$/.exec(state.options.model)?.[1] ?? null : state.options.effort;
}
function writeAgentStatus(state) {
  const dir = state.options.agentStatusDir;
  if (!dir) return;
  let tmp;
  try {
    const time = Date.now();
    let status = 'running';
    let detail = state.activity || '启动中';
    switch (state.status) {
      case 'new': detail = '启动中'; break;
      case 'running': {
        if (state.waitingQuestions?.length) {
          status = 'waiting';
          detail = `等待回答：${state.waitingQuestionText}`;
          break;
        }
        const quietMs = time - Date.parse(state.lastActivityAt);
        if (quietMs > state.options.warnMin * 60_000) {
          status = 'warning';
          detail = `${quietDuration(quietMs)}没有动静${networkNote(state)} · ${detail}`;
        }
        break;
      }
      case 'waiting-retry': status = 'waiting'; break;
      case 'completed': status = 'completed'; detail = '已交付，待验收'; break;
      case 'stopped': status = 'stopped'; detail = '已手动停止'; break;
      case 'failed': status = 'error'; detail = state.error; break;
      case 'timeout': status = 'error'; detail = '本轮超时'; break;
    }
    detail = Array.from(String(detail ?? '').split(/[\r\n\u2028\u2029]/)[0]).slice(0, 120).join('');
    const id = `codex-${/^[A-Za-z0-9._-]+$/.test(state.task) ? state.task : createHash('sha1').update(state.task, 'utf8').digest('hex').slice(0, 12)}`;
    const effort = displayEffort(state);
    const effortName = new Map([['off', '关闭'], ['minimal', '最低档'], ['low', '低档'], ['medium', '中档'], ['high', '高档'], ['xhigh', '超高档'], ['max', '最高档']]).get(effort) ?? effort;
    const model = state.options.model;
    const agent = agentName(state);
    const tier = agent === 'Codex' ? resolveCodexServiceTier(state.options, process.env) : null;
    const tierName = new Map([['default', '普通'], ['fast', '快速'], ['ultrafast', '超快'], ['priority', '优先'], ['flex', '弹性']]).get(tier) ?? (tier || null);
    const label = `${agent}：${state.task}（${[model && model !== 'best' ? model : '', effort ? `${effortName}推理` : '', tierName].filter(Boolean).join(' · ')}）`;
    const file = path.join(dir, `${id}.json`);
    if (lastAgentStatus?.file === file && lastAgentStatus.status === status &&
        lastAgentStatus.label === label && lastAgentStatus.detail === detail && time - lastAgentStatus.time < 1000) return;
    tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, label, state: status,
      detail, startedAt: state.runStartedAt, updatedAt: new Date(time).toISOString(),
      ...(Number.isInteger(state.supervisorPid) && state.supervisorPid > 0 ? { pid: state.supervisorPid } : {}) }));
    fs.renameSync(tmp, file);
    lastAgentStatus = { file, status, label, detail, time };
  } catch { /* Host status must never interrupt the task or recreate a removed session. */ }
  finally {
    if (tmp) { try { fs.unlinkSync(tmp); } catch { /* renamed or unavailable */ } }
  }
}

// Persistence failures belong to this process, never to the on-disk task schema.
const persistenceErrors = new Map();
function persistenceError(state) {
  if (!persistenceErrors.has(state.task)) persistenceErrors.set(state.task, { code: null, feedCode: null, noticeAt: null, notice: null });
  return persistenceErrors.get(state.task);
}
function persistenceNotice(state, code) {
  const error = persistenceError(state);
  const time = Date.now();
  if (error.noticeAt == null || time - error.noticeAt >= 5 * 60_000) {
    error.noticeAt = time;
    error.notice = `⚠ ${state.task} 状态写不进磁盘（${code}），已暂存在内存，恢复后会补写`;
  }
  // The warning may itself be unwritable. Keep just this snapshot until recovery.
  if (error.notice && feed(state, error.notice)) error.notice = null;
}
function saveState(state) {
  const error = persistenceError(state);
  try {
    const tmp = `${statePath(state.task)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, statePath(state.task));
    if (publishAgentStatus) writeAgentStatus(state);
  } catch (err) {
    error.code = err.code || 'UNKNOWN';
    persistenceNotice(state, error.code);
    return false;
  }
  if (error.code || error.feedCode) {
    persistenceNotice(state, error.code || error.feedCode);
    if (!error.notice && feed(state, `✔ ${state.task} 状态已补写`)) {
      error.code = null;
      error.feedCode = null;
    }
  }
  return true;
}

function registerCrashHandlers(state) {
  const fail = (err) => {
    const message = Array.from(String(err?.message ?? err).split(/[\r\n\u2028\u2029]/)[0]).slice(0, 200).join('');
    state.status = 'failed';
    state.error = message;
    state.endedAt = now();
    state.exitCode = 1;
    try { saveState(state); } catch { /* best effort during a crash */ }
    try { writeAgentStatus(state); } catch { /* independent of state.json */ }
    try { console.error(`[foreman] 未捕获异常，任务停下：${message}`); } catch { /* stderr may also be unavailable */ }
    process.exit(1);
  };
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  crashHandler = fail;
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code !== 'ESRCH'; }
}

const terminal = (s) => ['completed', 'failed', 'timeout', 'stopped'].includes(s.status);
const short = (text, n) => Array.from(String(text ?? '').split(/\r?\n/)[0]).slice(0, n).join('');
const clock = (at = now()) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
function duration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)}分${sec % 60}秒`;
  return `${Math.floor(sec / 3600)}时${String(Math.floor(sec / 60) % 60).padStart(2, '0')}分`;
}
const feedPath = (task) => path.join(runDir(task), 'feed.log');
const feedSize = (task) => { try { return fs.statSync(feedPath(task)).size; } catch { return 0; } };
function appendFeed(state, text) {
  try {
    fs.appendFileSync(feedPath(state.task), text);
    return true;
  } catch (err) {
    persistenceError(state).feedCode = err.code || 'UNKNOWN';
    return false;
  }
}
function feed(state, text) {
  return appendFeed(state, `${clock()} ${text}\n`);
}
function activity(state, value) {
  if (!value) return;
  if (state.waitingQuestions?.length) value = `等待回答 #${state.waitingQuestions[0]}`;
  value = short(value, 100);
  if (state.activity === value) return;
  state.activity = value;
  state.activityAt = now();
  saveState(state);
}
function commandDescription(value) {
  let command = String(value || '');
  const assignment = /^[ \t]*[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\n]*"|'[^'\n]*'|\\.|[^\s;&|])*[ \t]+/;
  const cd = /^\s*cd\s+(?:"[^"\n]*"|'[^'\n]*'|(?:\\.|[^\s;&])+)[ \t]*(?:&&|;)[ \t]*/;
  for (;;) {
    const before = command;
    command = command.replace(assignment, '').replace(/^(?:\/\S*\/)?(?:ba|z|da)?sh\s+-lc\s+(['"])([\s\S]*)\1$/, '$2').replace(cd, '');
    if (command === before) break;
  }
  const ownCommand = command.split(/\r?\n/)[0].match(/^(?:(?:"[^"]*\bnode"|'[^']*\bnode'|(?:\S*\/)?node)\s+)?(?:"[^"]*\/foreman\.mjs"|'[^']*\/foreman\.mjs'|(?:[^\s'";|]*\/)?foreman\.mjs)\s+(ask|inbox)\s+[^\s;&|]+(.*)$/);
  if (ownCommand) return ownCommand[1] === 'inbox' ? '查看信箱'
    : /(?:^|\s)--no-wait(?:\s|$)/.test(ownCommand[2]) ? '提问（不阻塞）' : '提问';
  const word = String.raw`(?:"[^"\n]+"|'[^'\n]+'|[^\s<>;&|]+)`;
  const firstLine = command.split(/\r?\n/)[0].trim();
  const catWrite = firstLine.match(new RegExp(`^cat\\s*(>>?)\\s*(${word})\\s*<<-?\\s*${word}\\s*$`))
    || firstLine.match(new RegExp(`^cat\\s*<<-?\\s*${word}\\s*(>>?)\\s*(${word})\\s*$`));
  const teeWrite = firstLine.match(new RegExp(`^tee\\s+(-a\\s+)?(${word})\\s*<<-?\\s*${word}\\s*$`));
  if (catWrite || teeWrite) {
    const match = catWrite || teeWrite;
    const file = match[2].replace(/^(['"])(.*)\1$/, '$2');
    const append = catWrite ? match[1] === '>>' : Boolean(match[1]);
    return `${append ? '追加' : '写入'} ${path.basename(file)}`;
  }
  const heredoc = command.match(/^(?:\/\S*\/)?(python3?|node|bash|sh|ruby)\b[^\n]*?<<-?\s*(?:'([^']+)'|"([^"]+)"|(\w+))/);
  if (heredoc) {
    const name = heredoc[1].replace(/^python3?$/, 'python');
    const delimiter = heredoc[2] || heredoc[3] || heredoc[4];
    const lines = command.split(/\r?\n/).slice(1);
    const end = lines.findIndex((line) => line.trim() === delimiter);
    const code = (end < 0 ? lines : lines.slice(0, end)).map((line) => line.trim())
      .find((line) => line && !/^(?:#|\/\/|\/\*|\*|import\b|from\b|require\b)/.test(line));
    return `${name[0].toUpperCase()}${name.slice(1)} 脚本${code && Array.from(code).length <= 40 ? `：${code}` : ''}`;
  }
  return short(command, 60);
}

function eventActivity(ev) {
  const item = ev.item;
  if (!item || !['item.started', 'item.updated', 'item.completed'].includes(ev.type)) return;
  switch (item.type) {
    case 'command_execution': {
      if (ev.type === 'item.updated') break;
      const description = commandDescription(item.command);
      if (['提问', '提问（不阻塞）', '查看信箱'].includes(description)) return description;
      return `${ev.type === 'item.started' ? '运行' : '跑完'} ${description}`;
    }
    case 'file_change': {
      const files = Array.isArray(item.changes) ? item.changes.filter((c) => typeof c?.path === 'string') : [];
      if (files.length) return `修改 ${path.basename(files[0].path)}${files.length > 1 ? ` 等 ${files.length} 个文件` : ''}`;
      break;
    }
    case 'reasoning': return '思考中';
    case 'agent_message': if (ev.type === 'item.completed') return `说明：${short(item.text, 100)}`; break;
    case 'web_search': return `搜索 ${short(item.query, 32)}`;
    case 'mcp_tool_call': return `调用工具 ${short(item.tool, 30)}`;
    case 'todo_list': return '更新计划';
  }
}
function dshActivity(ev) {
  if (ev.type === 'thinking') return '思考中';
  if (ev.type === 'text') return `说明：${short(ev.text, 100)}`;
  if (ev.type === 'tool_call') {
    if (typeof ev.input?.command === 'string') {
      const description = commandDescription(ev.input.command);
      return ['提问', '提问（不阻塞）', '查看信箱'].includes(description) ? description : `运行 ${description}`;
    }
    return `调用工具 ${short(ev.tool, 30)}`;
  }
}
function agyActivity(ev) {
  const step = ev.event === 'step_update' && ev.step_update;
  if (!step || step.step_type !== 'tool') return;
  const name = step.tool_name || step.tool_info?.name || '';
  const params = step.tool_info?.parameters || {};
  const file = Object.entries(params).find(([key, value]) => /path|file/i.test(key) && typeof value === 'string')?.[1];
  if (name === 'run_command') {
    const description = commandDescription(params.CommandLine);
    if (['提问', '提问（不阻塞）', '查看信箱'].includes(description)) return description;
    return `${step.state === 'DONE' ? '跑完' : '运行'} ${description}`;
  }
  if (['write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file', 'notebook_edit'].includes(name)) return `修改 ${path.basename(file || '')}`;
  if (name === 'view_file') return `读取 ${path.basename(file || '')}`;
  if (name === 'search_web') return `搜索 ${short(params.query || params.Query, 32)}`;
  return `调用工具 ${short(name, 30)}`;
}
const reviewLabels = { accept: '验收通过', rework: '待返工', decision: '待用户决策' };
function readReview(task, round) {
  if (!Number.isSafeInteger(round)) return null;
  const review = readJSON(mailPath(task, 'reviews', 'turn-' + round));
  return review?.round === round && Object.hasOwn(reviewLabels, review.verdict) ? review : null;
}

async function reviewTurn(task, opts) {
  const { round, verdict } = opts;
  const text = (await readPrompt(opts.message)).trim();
  if (!text) throw new Error('请写明验收依据或待决问题');
  loadState(task);
  return mailLock(task, () => {
    const state = loadState(task);
    if (state.status !== 'completed' || state.turns.at(-1)?.n !== round)
      throw new Error('请核对最新已交付轮次，不能验收运行中、失败或过期的交付');
    const existing = readReview(task, round);
    if (existing && existing.verdict !== 'decision') throw new Error('该轮已有验收结论');
    atomicJSON(mailPath(task, 'reviews', 'turn-' + round), { round, verdict, text, createdAt: now() });
    console.log(`第 ${round} 轮 · ${reviewLabels[verdict]}
${text}`);
    return 0;
  });
}

// Only warn about visible structure. Evidence and subitems are reviewed by the lead.
function fieldNotice(kind, template, text) {
  const heading = /^(?:#{2,6}\s+)?(?:[一二三四五六七八九十百]+、|[0-9]+[、.)])\s*|^#{2,6}\s+/;
  const clean = s => s.replace(/^[* \t#：:\-]+|[* \t#：:\-]+$/g, '');
  const fields = template.split(/\r?\n/).map(line => line.trim().replace(/^\*+/, ''))
    .filter(line => heading.test(line)).map(line => clean(line.replace(heading, '').split(/[：:]/, 1)[0])).filter(Boolean);
  if (!fields.length) return `${kind}未识别到分栏标题，请按原文逐项核对。`;
  const names = new Set(fields);
  const missing = new Set(fields);
  let current;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const body = line.trim().replace(/^[-* ]+/, '').replace(heading, '');
    const i = body.search(/[：:]/);
    const label = clean(i < 0 ? body : body.slice(0, i));
    if (names.has(label)) {
      current = label;
      if (i < 0 || !clean(body.slice(i + 1))) continue;
    }
    if (!current || !clean(line)) continue;
    missing.delete(current);
    current = undefined;
  }
  if (missing.size) return `${kind}可能漏填或留空：${short([...missing].join('、'), 300)}。请逐栏核对，没有就写「无」。`;
}

function finalText(state) {
  const task = state.task;
  const last = state.turns.at(-1);
  let text;
  const review = state.status === 'completed' && readReview(task, last?.n);
  if (review) text = `${task} 第 ${review.round} 轮 · ${reviewLabels[review.verdict]}\n${review.text}`;
  else if (state.status === 'completed') text = `📦 ${task} 已交付，待验收（第 ${last.n} 轮，用时 ${duration(Date.parse(last.endedAt) - Date.parse(last.startedAt))}）`;
  else if (state.status === 'stopped') text = `■ ${task} 已手动停止`;
  else if (state.status === 'timeout') text = `⏱ ${task} 超时停下，等待处理（不算失败；用 send 让它从断点接着做）`;
  else text = `❌ ${task} 失败：${short(state.error, 1000)}`;
  let reply = '';
  try { reply = fs.readFileSync(last.files.last, 'utf8'); } catch { /* no reply */ }
  if (state.status === 'completed' && !review) {
    let template;
    try { template = fs.readFileSync(path.join(runDir(task), `turn-${last.n}.report.md`), 'utf8'); }
    catch { /* Older rounds did not save templates. */ }
    const notice = template && fieldNotice('交活报告', template, reply);
    if (notice) text += `\n${clock(state.endedAt)} ⚠ ${notice}`;
  }
  if (state.status !== 'stopped' && (state.status === 'completed' || reply.trim())) {
    const chars = Array.from(reply);
    if (chars.length > 6000) reply = chars.slice(0, 6000).join('') + `…（完整内容见 ${last.files.last}）`;
    text += `\n${clock(state.endedAt)} --- ${agentName(state)} 回复 ---\n${reply}`;
  }
  return `${clock(state.endedAt)} ${text}\n`;
}
const exitStatus = (s) => s.exitCode ?? ({ completed: 0, failed: 2, timeout: 4, stopped: 5 }[s.status]);
// Read the mailbox itself: state.waitingQuestions can lag behind an answer.
function blockingQuestion(state) {
  return mailFiles(state.task, 'questions').map(readJSON).find((q) => q && !q.noWait && q.turn === state.turns.length
    && !fs.existsSync(mailPath(state.task, 'answers', `a-${q.n}`))
    && !fs.existsSync(mailPath(state.task, 'outcomes', `q-${q.n}`))
    && Date.now() - Date.parse(q.createdAt) < q.waitMin * 60_000);
}
const shellTask = (task) => /^[\p{L}\p{N}._-]+$/u.test(task) ? task : `'${task}'`;
const runDirPrefix = () => RUNS === DEFAULT_RUNS ? '' : `FOREMAN_RUN_DIR="${RUNS}" `;
const foremanCommand = () => `${runDirPrefix()}node "${SCRIPT}"`;
const watchCommand = (task) => `${foremanCommand()} watch ${shellTask(task)}`;
function questionNotice(state, question) {
  const command = foremanCommand();
  return `❓ ${state.task} 正在等你回答 #${question.n}：${short(question.text, 300)}
完整问题：${mailPath(state.task, 'questions', `q-${question.n}`)}
回答：${command} answer ${shellTask(state.task)} ${question.n} <<'EOF' … EOF；回答后用 Monitor 运行 ${command} watch ${shellTask(state.task)} 继续跟踪`;
}
async function watch(task, offset, watchMin = 29) {
  const deadline = Date.now() + watchMin * 60_000;
  let state = loadState(task);
  const unexpectedExit = () => {
    console.log(`${clock()} ❌ ${task} 监督进程意外退出，详见 ${path.join(runDir(task), 'supervisor.log')}`);
    return 6;
  };
  if (heal(state) || (state.status === 'failed' && state.exitCode === 6)) return unexpectedExit();
  if (offset == null && terminal(state)) {
    process.stdout.write(finalText(state));
    return exitStatus(state);
  }
  if (offset == null) {
    const question = blockingQuestion(state);
    if (question) { console.log(questionNotice(state, question)); return 7; }
    offset = feedSize(task);
    const waiting = state.waitingQuestions?.[0];
    const answered = waiting != null && fs.existsSync(mailPath(task, 'answers', `a-${waiting}`));
    if (waiting != null && !answered) console.log(`${clock()} … ${task} 等待回答 #${waiting}：${state.waitingQuestionText}`);
    else {
      const detail = answered ? `已回答 #${waiting}，等待 ${agentName(state)} 继续` : state.activity || '启动中';
      console.log(`${clock()} … ${task} 进行中：${detail}（已运行 ${duration(Date.now() - Date.parse(state.runStartedAt || state.createdAt))}）`);
    }
  }
  const drain = () => {
    const size = feedSize(task);
    if (size <= offset) return;
    const fd = fs.openSync(feedPath(task), 'r');
    try {
      const data = Buffer.alloc(size - offset);
      const read = fs.readSync(fd, data, 0, data.length, offset);
      process.stdout.write(data.subarray(0, read));
      offset += read;
    } finally { fs.closeSync(fd); }
  };
  for (;;) {
    state = loadState(task);
    drain();
    if (terminal(state)) return state.exitCode === 6 ? unexpectedExit() : exitStatus(state);
    const question = blockingQuestion(state);
    if (question && (state.mailboxSeen?.[`q-${question.n}`] || Date.now() >= deadline)) {
      console.log(questionNotice(state, question));
      return 7;
    }
    if (!pidAlive(state.supervisorPid)) {
      // Recheck after observing death: the supervisor may just have published its final state.
      state = loadState(task);
      drain();
      if (heal(state)) return unexpectedExit();
      if (terminal(state)) return state.exitCode === 6 ? unexpectedExit() : exitStatus(state);
      return unexpectedExit();
    }
    if (Date.now() >= deadline) {
      console.log(`⏳ ${task} 仍在运行（跟踪满 ${watchMin} 分钟自动交回，任务不受影响）；继续跟踪：${watchCommand(task)}`);
      return 8;
    }
    await sleep(Math.min(500, Math.max(1, deadline - Date.now())));
  }
}

function heal(state) {
  if (!state.task || !['running', 'waiting-retry'].includes(state.status)
      || pidAlive(state.supervisorPid) || pidAlive(state.pid)) return false;
  state.status = 'failed';
  state.error = '监工进程意外退出（未留下结束状态）';
  state.endedAt = now();
  state.exitCode = 6;
  saveState(state);
  writeAgentStatus(state);
  return true;
}

function agentCliAvailable(agentId, cwd) {
  const bin = { codex: CODEX_BIN, dsh: DSH_BIN, agy: AGY_BIN }[agentId];
  if (!bin) return false;
  const candidates = bin.includes('/') || bin.includes(path.sep) ? [path.resolve(cwd, bin)]
    : (process.env.PATH ?? '/usr/bin:/bin').split(path.delimiter).map((dir) => path.resolve(cwd, dir, bin));
  return candidates.some((file) => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  });
}

function peerDispatchInstructions(state, peers) {
  return peers.map((peer) => {
    const suffix = `-${peer.id}-01`;
    const taskName = Array.from(state.task);
    const hash = taskName.length + suffix.length > 40 ? `-${createHash('sha1').update(state.task).digest('hex').slice(0, 6)}` : '';
    const task = `${taskName.slice(0, 40 - suffix.length - hash.length).join('')}${hash}${suffix}`;
    return `
遇到 ${peer.name} 职责范围内的部分（${peer.role || '按默认职责执行。'}），交给 ${peer.name} 子代理。用下面的命令派活（命令超时设为 10 分钟，退出码 7 表示它正在提问，退出码 8 时按提示继续跟踪）：
  ${runDirPrefix()}node "${SCRIPT}" start ${shellTask(task)} --agent ${peer.id} --cd <工作目录> <<'EOF'
  交代：用户的目标、已定的决定、允许修改的文件、验收标准和交回内容。
  EOF
多次转派时递增序号。待子任务交回后核对结果，再整合改动。`;
  }).join('\n');
}

function dispatchDocument(name) {
  const roles = process.env.MATOU_FOREMAN_ROLES_FILE;
  const dir = roles && path.basename(roles) === 'dispatch-roles.json' ? path.dirname(roles) : null;
  const file = dir ? path.join(dir, 'dispatch-' + name) : path.join(path.dirname(LEGACY_RUNS || RUNS), name);
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) throw new Error(`派活文档为空：${file}`);
    return text;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return fs.readFileSync(path.join(SKILL_DIR, name), 'utf8');
  }
}

// Appended to every prompt so each brief does not have to restate the run protocol.
function protocolFooter(state, review) {
  const rules = dispatchDocument('handbook.md');
  const revision = createHash('sha256').update(rules).digest('hex');
  if (state.turns.length && revision !== state.handbookRevision)
    feed(state, `协作手册已更新，本轮起使用以下全文：\n${rules}`);
  state.handbookRevision = revision;
  const transcript = state.ownerSession?.transcriptPath || state.transcriptPath;
  const command = foremanCommand();
  const task = shellTask(state.task);
  const transcriptRule = transcript ? `- 交代书是发起方的转述摘要，不是圣旨。实现、界面还原和方案取舍类任务，开工前先运行 \`${command} transcript ${task}\` 扫一遍用户原话和主会话讨论脉络，再对照交代书；调研、只读审查等轻量任务按需查看（加 \`--last N\` 或 \`--all\` 调整范围；原始记录：${transcript}）。对话里中途被用户否掉的想法以用户后续确认为准。\n` : '';
  const images = state.pendingImages ?? [];
  const imageSection = images.length ? `\n## 本轮附图\n${images.map((image) => `- ${image}`).join('\n')}\n（如当前工具支持多模态看图已直接附带；需要核对原图细节时也可直接读取上述路径。）\n` : '';
  const dir = state.artifactsDir || runDir(state.task);
  const progress = path.join(dir, 'progress.log');
  const isAgyOrchestrator = state.agent === 'agy' && /orchestrator/i.test(state.options.model ?? '');
  const askWaitMin = state.options.askWaitMin ?? DEFAULTS.askWaitMin;
  const topLevel = (Number(process.env.MATOU_FOREMAN_DEPTH) || 0) === 0;
  const peers = topLevel ? (state.options.subDispatchPeers ?? []).filter((peer) => agentCliAvailable(peer.id, state.options.cd)) : [];
  const legacyDsh = state.options.subDispatchPeers == null && !['dsh', 'agy'].includes(state.agent)
    && state.options.allowDshSubDispatch !== false && agentCliAvailable('dsh', state.options.cd);
  const dispatchRule = peers.length
    ? `不要使用 agent-foreman 技能。外部协作只使用下面的 foreman start 命令。${state.agent === 'codex' && state.options.terraModel ? '内部子代理仅按下方 terra 约定使用。' : state.agent !== 'agy' ? '内部子代理禁用。' : ''}`
    : `不要使用 agent-foreman 技能，不要再启动 codex${isAgyOrchestrator ? '。' : state.agent !== 'agy' && state.options.terraModel ? '；只允许下述 terra 界面操作子代理，不要派生其他子 Agent。' : '，也不要派生子 Agent。'}`;
  const roleSection = formatWorkerRoleSection(state);
  return `

---
## 本轮协作手册（替换之前的手册）
${rules}
${imageSection}${roleSection}
## 运行约定
- 你是协作者，与发起方是并肩同事，共同对用户的原始意图负责。本轮为${state.threadId ? '续做，沿用已确认的任务决定' : '新会话首次开工'}。手册不改变用户授权、项目限制和任务目标。
- 本轮动手前运行 ${command} guide kickoff ${task} ${state.turns.length + 1}，按本轮「开工与沟通」处理对齐、提问和分歧。需提问或提出异议用下方 ask。
- 有分歧先用 ask 讨论，双方都以用户原始意图为准；发起方答复后仍有实质分歧，暂停争议项并在 ask 里标明「请升级给用户」。方向分歧、原意核对、升级给用户的问题和需要用户授权的操作，等不到答复就停下结束本轮并说明在等什么，不按自己的倾向先做。
${review ? `- 上轮验收反馈（${reviewLabels[review.verdict]}）：${review.text}\n` : ''}${transcriptRule}- 付费、对外发送、发布、删除数据或不可逆操作须先得到用户授权。
- ${dispatchRule}
- 需要的工具（如某个 MCP 服务）一开始没出现时，先等 30 秒再查一次，仍然没有才算没有；不要一看不到就下结论或改用别的办法。
- 只在工作目录 ${state.options.cd}${state.options.addDirs.length ? `（另允许：${state.options.addDirs.join('、')}）` : ''}和本任务材料目录内写文件；不要执行 git push；只有交代书明确要求时才 git commit，并且只提交到交代书指定的分支。
- 协作材料放在 ${dir} 下，按需建目录。内部子代理共用本任务目录，转派的独立任务用自己的目录。要点放 notes/，草稿放 drafts/，原型放 mockups/，验证证据放 evidence/，临时文件放 temp/。除非用户另有指定，只有正式交付物才进入项目版本库。
- 提问：遇到必须先确认才能继续的问题，运行下面的命令（把命令超时设为 ${askWaitMin + 5} 分钟，即 ${(askWaitMin + 5) * 60_000} 毫秒）：
  ${runDirPrefix()}node "${SCRIPT}" ask ${shellTask(state.task)} <<'EOF'
  问题：写清背景、可选做法，以及你倾向哪一种、为什么
  EOF
  它会等待回答，最长 ${askWaitMin} 分钟。收到答复后按协作手册核对；等不到回答时按命令打印的说明处理。
- 不影响方向的小问题可以加 --no-wait，边做边等。
- 每完成一个步骤，运行 ${runDirPrefix()}node "${SCRIPT}" inbox ${shellTask(state.task)}，查看有没有新的回答或留言，结合目标核对。
- 进度：每完成一个步骤，向 ${progress} 追加一行「时间 步骤 结果」。
- 长命令（安装、渲染、录屏等超过 1 分钟的命令）把输出 tee 到 ${path.join(dir, 'logs')}/ 下的日志文件，例如 \`cmd 2>&1 | tee ${path.join(dir, 'logs')}/render.log\`。
- 自己做的取舍随时追加到 ${path.join(dir, 'decisions.md')}，每条写清决定和理由。
- 到达交代中写明的关卡时停下。交活前运行 ${runDirPrefix()}node "${SCRIPT}" guide report ${shellTask(state.task)} ${state.turns.length + 1} 读取本轮交活报告模板，只用于发给主会话的报告。每栏必填，没有就写「无」，不得删栏或留空。未验证的事项须说明原因及影响。${peers.length || !['dsh', 'agy'].includes(state.agent) ? `
- 通过 Foreman 转派前先运行 ${runDirPrefix()}node "${SCRIPT}" guide brief 逐栏写交代书，每栏必填，没有就写「无」。
- 派任何子代理（${peers.length ? 'Foreman 子任务或允许的内部子代理' : 'DSH 子任务、spawn_agent 子代理'}）时，防止意图在转述中丢失：交代开头写明「先读完原始交代 ${artifactFolder(state.task, 'briefs')}/run-*.prompt.md（按序号全部读完），其中的用户意图、已定的决定和范围同样约束你」，再写这次交给它的具体部分：写清原因、方案（改哪些地方、用什么做法）和已定的决定，具体怎么写由它定，只有你已确切知道做法时才写到步骤；方案要先调研才定得下来的，先让它只交调研结果和方案建议，你定了再让它做；要求它交回自己做的决定。它交回后，你先对照原始交代里的用户意图检查有没有偏，再整合；把它做的决定逐条并入交活报告，注明来自哪个子代理、取舍和风险。` : ''}${peerDispatchInstructions(state, peers)}${legacyDsh ? `
前端 UI 设计的部分（页面和组件的视觉设计、布局、样式、交互外观，以及把它们实现成前端界面代码）交给 DSH 子代理：运行下面的命令派活（命令超时设为 10 分钟；它跟踪满 29 分钟会以退出码 8 交回，按最后一行的命令继续跟踪；退出码 7 表示它在提问，按提示回答后继续跟踪）：
  ${runDirPrefix()}node "${SCRIPT}" start ${shellTask(state.task)}-界面-01 --agent dsh --cd <工作目录> <<'EOF'
  交代：用户要什么、已定的设计决定（配色、字号、间距、文案原文等）、要改哪些文件、不能碰什么、做完交回什么（截图或样稿路径）
  EOF
多次派活把序号 01 递增。它在改的文件，你等它交回后再动。交回后你检查结果、整合进其余代码；其余工作（逻辑、数据、后端、测试、构建）你自己做。` : ''}${state.agent !== 'agy' && state.options.terraModel ? `
操作电脑界面的部分（computer use：点按软件界面、操作桌面应用，包括 Blender 建模）不要自己做，交给 terra 子代理：用 spawn_agent 派子代理完成，参数 model="${state.options.terraModel}"、reasoning_effort="${state.options.effort}"、fork_turns="none"（必须是 none，否则模型设置不生效）。在任务说明里写清它需要的全部上下文、要操作什么、做完交回什么；它做完后由你检查结果再继续。其余工作（写代码、跑命令、读写文件、生成）你自己做。` : ''}${state.agent === 'agy' ? `
- 工作目录（也就是当前目录）是 ${state.options.cd}，交代里的相对路径都按它算；任务目录 ${dir} 用于协作材料。
- 提问一律用上面的 ask 命令，不要用 ask_question 工具：这里没有人能在界面上回答它。
- ask 命令会一直等到有回答，最长 ${askWaitMin} 分钟。它如果被转到后台运行，用 command_status 等它结束、拿到输出里的回答后再继续，不要没等到就往下做。
${isAgyOrchestrator ? `- 可以按需要派子代理（define_subagent、invoke_subagent 等）并行做，一两步就能做完的活自己做。派子代理时，防止意图在转述中丢失：交代开头写明「先读完原始交代 ${artifactFolder(state.task, 'briefs')}/run-*.prompt.md（按序号全部读完），其中的用户意图、已定的决定和范围同样约束你」，再写这次交给它的具体部分和要交回的东西；要求它每完成一步向 ${progress} 追加一行「时间 子代理名 步骤 结果」，只在工作目录和本任务材料目录内写文件，遇到要确认的问题交回给你、不要用 ask_question，并交回自己做的决定。它交回后，你先对照原始交代里的用户意图检查有没有偏，再整合；把它做的决定逐条并入交活报告，注明来自哪个子代理、取舍和风险。` : peers.length
    ? '- Antigravity 的内部子代理（browser_subagent、invoke_subagent、define_subagent 等）禁用。外部协作使用上面的 Foreman 命令。'
    : '- 不要派生子代理（browser_subagent、invoke_subagent、define_subagent 等），全部自己做。'}` : ''}`;

}

// `transcript <task>`: read-only view of the issuing session's dialogue. Tool output, thinking and
// system noise are dropped so a worker can check the user's own words and pasted image paths
// against the brief. Reads Claude Code, Codex, DSH and Antigravity conversation records.
const TRANSCRIPT_MAX_LINE_BYTES = 64 * 1024 * 1024; // Pasted screenshots make some user rows tens of MB.
const TRANSCRIPT_RECENT_TURNS = 12;
const TRANSCRIPT_INLINE_LIMIT = 15;
const TRANSCRIPT_USER_CAP = 8000;
const TRANSCRIPT_ASSISTANT_CAP = 2400;
const TRANSCRIPT_NOISE = ['<task-notification>', '<system-reminder>', '<SYSTEM_MESSAGE>', '<command-name>',
  '<local-command-stdout>', '<local-command-caveat>', '<bash-stdout>', '<bash-stderr>', '<environment_context>',
  '# AGENTS.md instructions', '<permissions instructions>', '[SYSTEM NOTIFICATION - NOT USER INPUT]'];
const CLAUDE_AUXILIARY = ['isMeta', 'isCompactSummary', 'isSidechain', 'is_sidechain', 'isApiErrorMessage'];
const SECRET_PATTERNS = [/\bbearer\s+[A-Za-z0-9._-]{16,}/gi, /\bsk-[A-Za-z0-9_-]{16,}/g, /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, /\bAKIA[0-9A-Z]{16}\b/g];
// Keeps the `key=` prefix of credential assignments; JWTs and private keys are replaced whole.
const CREDENTIAL_PATTERN = /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd)["']?\s*[:=]\s*)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s,;'"<>`]+)|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )?PRIVATE KEY-----|$)/gi;

function redactSecrets(text) {
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '[REDACTED]');
  return text.replace(CREDENTIAL_PATTERN, (_, prefix = '') => `${prefix}[REDACTED]`);
}

// Keep the head and tail of long text, preferring whole lines; only a line longer than the whole limit is cut.
function fitText(text, limit, marker = '…') {
  if (text.length <= limit) return text;
  const room = limit - marker.length;
  const fitLine = (line, width, tail) => line.length <= width ? line
    : line.length <= limit ? '' : tail ? line.slice(line.length - width) : line.slice(0, width);
  const lines = text.split('\n');
  const half = Math.floor(room / 2);
  if (lines.length === 1) return fitLine(text, half, false) + marker + fitLine(text, room - half, true);
  let head = '';
  for (const line of lines) {
    const part = fitLine(line, Math.max(0, half - head.length - 1), false);
    if ((!part && line) || head.length + part.length + 1 > half) break;
    head += part + '\n';
  }
  const remaining = room - head.length;
  const tail = [];
  let tailLength = 0;
  for (const line of lines.toReversed()) {
    const part = fitLine(line, Math.max(0, remaining - tailLength - 1), true);
    if ((!part && line) || tailLength + part.length + 1 > remaining) break;
    tailLength += part.length + 1;
    tail.unshift(part);
  }
  return head + marker + tail.map((line) => '\n' + line).join('');
}

const isTranscriptNoise = (text) => TRANSCRIPT_NOISE.some((prefix) => text.trimStart().startsWith(prefix));

function transcriptImagePath(block) {
  const value = [block.source?.path, block.source?.file_path, block.path, block.file_path, block.image_url?.url, block.image_url]
    .find((candidate) => typeof candidate === 'string')?.trim();
  return value && !value.startsWith('data:') && (value.startsWith('/') || value.startsWith('file://') || value.includes(':\\')) ? value : null;
}

function transcriptContent(content) {
  if (typeof content === 'string') {
    const text = content.trim();
    return text && !isTranscriptNoise(text) ? text : null;
  }
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const block of content) {
    const type = typeof block?.type === 'string' ? block.type : null;
    if (type === 'image' || type === 'input_image') {
      const image = transcriptImagePath(block);
      parts.push(image ? `[附图: ${image}]` : '[附图（内联图片）]');
    } else if (type == null || ['text', 'input_text', 'output_text'].includes(type)) {
      const text = typeof block?.text === 'string' ? block.text.trim() : '';
      if (text && !isTranscriptNoise(text)) parts.push(text);
    }
  }
  return parts.length ? parts.join('\n') : null;
}

// Returns [role, text] for a dialogue row, or null for tool calls, thinking, metadata and unknown rows.
function transcriptMessage(row) {
  if (!row || typeof row !== 'object') return null;
  let role;
  let content;
  const message = row.message;
  if ((row.type === 'user' || row.type === 'assistant') && message && typeof message === 'object' && !Array.isArray(message)) {
    // Claude Code: tool results arrive as user rows with tool_result blocks, which transcriptContent drops.
    if (CLAUDE_AUXILIARY.some((key) => row[key] === true) || message.role !== row.type) return null;
    [role, content] = [row.type, message.content];
  } else if (row.type === 'response_item' && row.payload?.type === 'message') { // Codex
    if (row.payload.role !== 'user' && row.payload.role !== 'assistant') return null;
    [role, content] = [row.payload.role, row.payload.content];
  } else if (row.type === 'user/message' || row.type === 'assistant/message') { // DSH
    [role, content] = [row.type.split('/')[0], row.data?.content];
  } else if (row.type === 'USER_INPUT' || row.source === 'USER_EXPLICIT') { // Antigravity
    [role, content] = ['user', row.content];
  } else if (row.type === 'PLANNER_RESPONSE' || row.source === 'MODEL') {
    [role, content] = ['assistant', row.content];
  } else return null;
  const text = transcriptContent(content);
  return text == null ? null : [role, text];
}

function appendTranscriptMessage(turns, role, text) {
  text = redactSecrets(text.replace(/\r\n?/g, '\n').replace(/(?!\n)\p{Cc}/gu, '')).trim();
  if (!text) return;
  const last = turns.at(-1);
  if (role === 'user') {
    // Consecutive user rows (text plus pasted images, retries) form one turn.
    if (last && !last.assistant.length) {
      if (last.user.at(-1) !== text) last.user.push(text);
      return;
    }
    turns.push({ index: turns.length + 1, user: [text], assistant: [] });
  } else if (last && last.assistant.at(-1) !== text) last.assistant.push(text);
}

function transcriptStream(file) {
  const source = fs.createReadStream(file);
  if (!file.endsWith('.zstd')) return source;
  if (typeof zlib.createZstdDecompress !== 'function') {
    source.destroy();
    throw new Error(`当前 Node.js 不支持解压 zstd，读不了压缩的会话记录：${file}（需要 Node.js 22.15 或更新）`);
  }
  const decoder = zlib.createZstdDecompress();
  source.on('error', (err) => decoder.destroy(err));
  return source.pipe(decoder);
}

// Dialogue turns plus the number of records too large or malformed to read.
async function readTranscript(file) {
  const turns = [];
  let skipped = 0;
  let chunks = [];
  let size = 0;
  let oversized = false;
  const add = (bytes) => {
    if (oversized || !bytes.length) return;
    if (size + bytes.length > TRANSCRIPT_MAX_LINE_BYTES) { oversized = true; chunks = []; return; }
    chunks.push(bytes);
    size += bytes.length;
  };
  const endLine = (atEnd) => {
    if (oversized) skipped++;
    else if (size) {
      let row;
      try { row = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
      catch { if (!atEnd) skipped++; } // A provider still writing leaves a partial last line.
      const message = transcriptMessage(row);
      if (message) appendTranscriptMessage(turns, ...message);
    }
    chunks = [];
    size = 0;
    oversized = false;
  };
  const stream = transcriptStream(file);
  try {
    for await (const chunk of stream) {
      let start = 0;
      for (let lf = chunk.indexOf(10); lf >= 0; lf = chunk.indexOf(10, start)) {
        add(chunk.subarray(start, lf));
        endLine(false);
        start = lf + 1;
      }
      add(chunk.subarray(start));
    }
  } catch (err) {
    if (file.endsWith('.zstd') && !['ENOENT', 'EACCES', 'EISDIR'].includes(err.code)) throw new Error(`无法解压 zstd 会话记录：${file}`);
    throw err;
  }
  endLine(true);
  return { turns, skipped };
}

function renderTranscript(task, file, turns, skipped, { all = false, last = null } = {}) {
  const command = foremanCommand();
  const total = turns.length;
  let out = `# 主会话原始对话脉络（任务：${task}）\n- 来源记录：${file}\n`;
  if (skipped) out += `- 注意：有 ${skipped} 条记录过大或无法解析，已跳过，其中可能有用户原话（例如带多张截图的那一轮）。拿不准时用 ask 向发起方核对。\n`;
  if (!total) return out + '- 未在记录中解析到用户对话轮次（可能为空会话或暂不支持的格式）。\n';
  let indices = [...turns.keys()];
  let omitted = null;
  let scope = `全部 ${total} 轮`;
  if (last != null) {
    const start = Math.max(0, total - last);
    indices = indices.slice(start);
    if (start) scope = `最近 ${total - start} 轮（共 ${total} 轮）`;
  } else if (!all && total > TRANSCRIPT_INLINE_LIMIT) {
    const tailStart = total - TRANSCRIPT_RECENT_TURNS;
    indices = [0, ...indices.slice(tailStart)];
    omitted = [2, tailStart];
    scope = `第 1 轮 + 最近 ${TRANSCRIPT_RECENT_TURNS} 轮（共 ${total} 轮，查看全部请加 --all）`;
  }
  out += `- 展示范围：${scope}\n`;
  out += `- 说明：已自动过滤工具调用输出与系统提示噪音；前期被用户否决或改口的想法以用户后续确认为准。如发现交代书遗漏或压缩了用户原意，请直接用 \`${command} ask ${shellTask(task)}\` 与发起方核对。\n\n`;
  for (const [position, index] of indices.entries()) {
    if (position === 1 && omitted) {
      const [from, to] = omitted;
      out += `……（已省略第 ${from}–${to} 轮，共 ${to - from + 1} 轮；运行 \`${command} transcript ${shellTask(task)} --all\` 可查看完整脉络）……\n\n`;
    }
    const turn = turns[index];
    out += `### 第 ${turn.index} 轮 · 用户原话\n${fitText(turn.user.join('\n\n'), TRANSCRIPT_USER_CAP)}\n`;
    if (turn.assistant.length) {
      const parts = turn.assistant;
      // Progress chatter between the first and last reply rarely carries the decision.
      const reply = parts.length <= 2 ? parts.join('\n\n')
        : `${parts[0]}\n\n（中间省略 ${parts.length - 2} 段过程播报）\n\n${parts.at(-1)}`;
      out += `\n**主会话回复：**\n${fitText(reply, TRANSCRIPT_ASSISTANT_CAP)}\n`;
    }
    out += '\n';
  }
  return out;
}

async function printTranscript(task, opts) {
  const state = loadState(task);
  const file = state.ownerSession?.transcriptPath || state.transcriptPath;
  if (!file) throw new Error(`任务 ${task} 没有关联的主会话记录路径（发起方启动时可用 --transcript 传入）`);
  try {
    if (!fs.statSync(file).isFile()) throw new Error('not a file');
    fs.accessSync(file, fs.constants.R_OK);
  } catch { throw new Error(`无法读取主会话记录文件（不存在或不可读）：${file}`); }
  const { turns, skipped } = await readTranscript(file);
  process.stdout.write(renderTranscript(task, file, turns, skipped, opts));
  return 0;
}

const MODEL_TIERS = { astra: 4, sol: 3, terra: 2, luna: 1 };
const MODEL_NAMES = { astra: '前沿', sol: '主力', terra: '均衡', luna: '快速' };
function modelInfo(model) {
  const match = /^gpt-(\d+(?:\.\d+)*)-([a-z][a-z0-9-]*)$/.exec(model.slug);
  return { ...model, version: match?.[1], series: match?.[2], tier: Object.hasOwn(MODEL_TIERS, match?.[2]) ? MODEL_TIERS[match[2]] : 0 };
}
function compareModels(a, b) {
  if (a.tier !== b.tier) return b.tier - a.tier;
  return compareModelVersions(a, b) || a.slug.localeCompare(b.slug);
}
function compareModelVersions(a, b) {
  const av = (a.version || '').split('.').map(Number), bv = (b.version || '').split('.').map(Number);
  for (let i = 0; i < Math.max(av.length, bv.length); i++) {
    const diff = (bv[i] || 0) - (av[i] || 0);
    if (diff) return diff;
  }
  return 0;
}
const supportsEffort = (model, effort) => Array.isArray(model.supported_reasoning_levels)
  && model.supported_reasoning_levels.some((level) => (typeof level === 'string' ? level : level?.effort) === effort);
async function modelCatalog() {
  const output = await new Promise((resolve, reject) => {
    const child = execFile(CODEX_BIN, ['debug', 'models'], {
      timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024, encoding: 'utf8',
    }, (err, stdout) => err ? reject(err) : resolve(stdout));
    child.stdin.end();
  });
  const catalog = JSON.parse(output);
  if (!Array.isArray(catalog.models) || catalog.models.some((m) => !m || typeof m.slug !== 'string')) {
    throw new Error('Invalid model catalog');
  }
  const models = catalog.models.map(modelInfo).sort(compareModels);
  rememberModels(models);
  return models;
}
function printModels(models, effort) {
  console.log(`slug\t档位\t版本\t支持 ${effort}\tvisibility`);
  for (const m of models) console.log(`${m.slug}\t${Object.hasOwn(MODEL_NAMES, m.series) ? MODEL_NAMES[m.series] : '未识别'}\t${m.version || '-'}\t${supportsEffort(m, effort) ? '是' : '否'}\t${m.visibility}`);
}
const modelKeyword = (request) => typeof request === 'string' && /^(best|astra|sol|terra|luna)$/i.test(request) ? request.toLowerCase() : null;
const MODEL_RECENT_MS = 7 * 24 * 60 * 60_000;
function readModelCache(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data?.version === 2 && data.entries && typeof data.entries === 'object' && !Array.isArray(data.entries)) {
      const recentModels = Array.isArray(data.recentModels) ? data.recentModels.filter((m) => {
        if (!m || typeof m.slug !== 'string' || typeof m.lastSeenAt !== 'string') return false;
        const age = Date.now() - Date.parse(m.lastSeenAt);
        return age >= 0 && age <= MODEL_RECENT_MS;
      }).map(modelInfo) : [];
      return { entries: data.entries, recentModels };
    }
    if (typeof data?.model === 'string' && typeof data.effort === 'string' && Number.isFinite(Date.parse(data.at))) {
      return { entries: { [`best:${data.effort}`]: data }, recentModels: [] };
    }
  } catch { /* no usable cache */ }
  return { entries: {}, recentModels: [] };
}
function saveModelCache(file, cache) {
  fs.mkdirSync(RUNS, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 2, ...cache }, null, 2));
  fs.renameSync(tmp, file);
}
function rememberModels(models) {
  const file = path.join(RUNS, '.model-resolution.json');
  const cache = readModelCache(file);
  const seen = new Map(cache.recentModels.map((m) => [m.slug, m]));
  const lastSeenAt = now();
  for (const { slug, series, version, visibility, supported_in_api, supported_reasoning_levels } of models) {
    seen.set(slug, { slug, series, version, visibility, supported_in_api, supported_reasoning_levels, lastSeenAt });
  }
  saveModelCache(file, { entries: cache.entries, recentModels: [...seen.values()] });
}
async function resolveModel(request, effort, warn, { showTable = false, refresh = false, getCatalog = modelCatalog } = {}) {
  const cacheFile = path.join(RUNS, '.model-resolution.json');
  const key = `${request}:${effort}`;
  const cache = readModelCache(cacheFile).entries[key];
  const usableCache = typeof cache?.model === 'string' && cache.model && !modelKeyword(cache.model)
    && cache.effort === effort && Number.isFinite(Date.parse(cache.at))
    && (cache.catalog == null || (Array.isArray(cache.catalog) && cache.catalog.every((m) => m && typeof m.slug === 'string')))
    && (request === 'best' || modelInfo({ slug: cache.model }).series === request);
  const age = Date.now() - Date.parse(cache?.at);
  if (!refresh && usableCache && cache.effort === effort && age >= 0 && age < 24 * 60 * 60_000) {
    if (showTable) printModels(cache.catalog || [], effort);
    return { model: cache.model, at: cache.at, cached: true };
  }
  let models;
  try { models = await getCatalog(); }
  catch {
    if (!usableCache) {
      throw new Error('无法获取 Codex 模型目录');
    }
    warn(`⚠ 获取模型目录失败，沿用上次解析的 ${cache.model}`);
    if (showTable) printModels(cache.catalog || [], effort);
    return { model: cache.model, at: cache.at, cached: true };
  }
  if (showTable) printModels(models, effort);
  const available = models.filter((m) => m.visibility === 'list' && m.supported_in_api === true && supportsEffort(m, effort));
  const unknown = available.filter((m) => m.series && !m.tier);
  if (unknown.length) warn(`⚠ 模型目录里有未识别的系列：${unknown.map((m) => m.slug).join('、')}，本次未采用，请确认是否为更高档`);
  const candidates = available.filter((m) => m.tier && (request === 'best' || m.series === request));
  let selected = candidates[0];
  if (!selected) throw new Error(request === 'best' ? `没有找到支持 ${effort} 推理档位的可用模型` : `没有可用的 ${request} 系列模型（推理档位 ${effort}）`);
  const upgrade = typeof selected.upgrade === 'string' ? selected.upgrade : selected.upgrade?.model;
  selected = candidates.find((m) => m.slug === upgrade) || selected;
  const modelCache = readModelCache(cacheFile);
  // Current eligibility and upgrade hints still govern models listed in this catalog.
  const listed = new Set(models.map((m) => m.slug));
  const recent = modelCache.recentModels.filter((m) => m.series === selected.series && m.tier
    && !listed.has(m.slug) && m.visibility === 'list' && m.supported_in_api === true && supportsEffort(m, effort))
    .sort(compareModels)[0];
  if (recent && compareModelVersions(recent, selected) < 0) {
    selected = recent;
    warn(`⚠ 模型目录可能是旧的（缺 ${selected.slug}），沿用最近见过的 ${selected.slug}`);
  }
  const at = now();
  const catalog = models.map(({ slug, series, version, visibility, supported_reasoning_levels }) =>
    ({ slug, series, version, visibility, supported_reasoning_levels }));
  modelCache.entries[key] = { model: selected.slug, effort, at, candidates: candidates.map((m) => m.slug), catalog };
  saveModelCache(cacheFile, modelCache);
  return { model: selected.slug, at, cached: false };
}

function checkUserConfig(task) {
  const configFile = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
  let config;
  try {
    config = fs.readFileSync(configFile, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') {
      fs.mkdirSync(runDir(task), { recursive: true });
      fs.appendFileSync(path.join(runDir(task), 'supervisor.log'), `${now()} 无法读取 Codex 配置 ${configFile}（${err.code}），跳过配置检查。\n`);
    }
    return;
  }
  // Only root-level assignments before the first TOML table are relevant.
  for (const line of config.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    const match = line.match(/^\s*model_instructions_file\s*=\s*(.*)$/);
    if (!match) continue;
    const raw = match[1].trim();
    const quoted = raw.match(/^("(?:\\.|[^"\\])*"|'[^']*')/);
    const value = quoted ? quoted[1].slice(1, -1) : raw.split('#')[0].trim();
    throw new Error(`你的 Codex 配置里设置了自定义指令文件（${value}）。按约定，监工派的任务只使用 Codex 官方指令。请先从 ${configFile} 去掉这一行再派活。`);
  }
}

/** Codex 0.169+ rejects --output-last-message paths whose parent traverses a symlink. */
function physicalPath(file) {
  const resolve = (value) => fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
  try { return resolve(file); } catch {
    try { return path.join(resolve(path.dirname(file)), path.basename(file)); } catch { return file; }
  }
}

function buildArgs(state, lastFile, resume) {
  const o = state.options;
  // Codex attaches images with -i; on resume they belong to the resume subcommand.
  const images = (state.pendingImages ?? []).flatMap((image) => ['-i', image]);
  const args = [
    'exec', '--skip-git-repo-check', '--disable', 'unbounded_connection_retries', '--json',
    '-s', o.fullAccess ? 'danger-full-access' : 'workspace-write', '-C', o.cd, ...(resume ? [] : images),
    '-m', o.model, '-c', `model_reasoning_effort="${o.effort}"`,
    '-c', `service_tier="${resolveCodexServiceTier(o, process.env)}"`,
    // Codex auto-approves MCP permission prompts with full access + never (including per-tool prompt mode).
    '-c', 'approval_policy="never"',
    '--add-dir', physicalPath(runDir(state.task)), '-o', physicalPath(lastFile),
  ];
  if (o.network) args.push('-c', 'sandbox_workspace_write.network_access=true');
  if (o.noProjectDoc) args.push('-c', 'project_doc_max_bytes=0');
  for (const d of extraDirs(state)) args.push('--add-dir', d);
  return resume ? [...args, 'resume', ...images, state.threadId, '-'] : [...args, '-'];
}

// Directories every agent may use besides the work dir: task materials, --add-dir and this round's image folders.
function extraDirs(state) {
  const dirs = state.artifactsDir ? [physicalPath(state.artifactsDir)] : [];
  dirs.push(...state.options.addDirs);
  for (const image of state.pendingImages ?? []) dirs.push(path.dirname(image));
  return [...new Set(dirs)];
}

const dshPatchPath = (state) => path.join(runDir(state.task), 'dsh.patch.yml');
function configureDsh(state) {
  const o = state.options;
  const aliases = { flash: 'deepseek-flash', pro: 'deepseek-v4-pro' };
  if (Object.hasOwn(aliases, o.model)) o.model = aliases[o.model];
  if (!['off', 'low', 'high', 'max'].includes(o.effort)) throw new Error('DSH --effort must be off, low, high or max');
  delete o.modelRequest;
  delete o.terraModel;
  // JSON strings are valid YAML scalars, including model names containing punctuation.
  fs.writeFileSync(dshPatchPath(state), `- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: ${JSON.stringify(o.model)}\n    reasoningEffort: ${JSON.stringify(o.effort)}\n- id: bash-sandbox\n  config:\n    timeoutMs: 1800000\n`);
}
function buildDshArgs(state, resume) {
  // Launcher flags must precede the first headless flag: the rest is passed through.
  const args = ['--profile', 'headless', '--patch', dshPatchPath(state), '--json', '--approval-policy', 'never',
    '--permission-mode', state.options.fullAccess ? 'danger-full-access' : 'workspace-write', '--add-dir', runDir(state.task)];
  for (const d of extraDirs(state)) args.push('--add-dir', d);
  if (resume) args.push('--session-id', state.threadId);
  return [...args, '-'];
}

async function configureAgy(state, request, resolveSeries = false) {
  const o = state.options;
  if (!['low', 'medium', 'high', 'xhigh'].includes(o.effort)) throw new Error('Antigravity --effort must be low, medium, high or xhigh');
  if (request != null || !AGY_EFFORT_FAMILIES.includes(o.modelRequest)) delete o.modelRequest;
  delete o.terraModel;
  if (request == null) return; // send inherits the resolved model without another catalog request.
  const series = request.toLowerCase();
  const family = AGY_EFFORT_FAMILIES.includes(series);
  if (!resolveSeries && !family && !AGY_SERIES.includes(series)) { o.model = request; return; }
  const output = await new Promise((resolve, reject) => {
    const child = execFile(AGY_BIN, ['models'], { cwd: o.cd, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const error = stderr?.trim() || err.message;
        reject(new Error(`${AGY_QUOTA.test(error) ? 'Antigravity 额度用完：' : 'agy models 失败：'}${error}`));
      });
    child.stdin.end();
  });
  if (family) {
    const model = `${series}-${o.effort}`;
    if (!new RegExp(`\\b${model}\\b`).test(output)) throw new Error(`没有可用的 ${request} 模型（推理档位 ${o.effort}）`);
    o.model = model;
    o.modelRequest = series;
    feed(state, `${series} → ${o.model}（推理档位 ${o.effort}）`);
    return;
  }
  const models = [...output.matchAll(/\bgemini-(\d+(?:\.\d+)*)-([a-z0-9]+(?:-[a-z0-9]+)*)-(low|medium|high|xhigh)\b/g)]
    .filter((match) => match[2] === series && match[3] === o.effort)
    .map((match) => ({ slug: match[0], version: match[1] }))
    .sort(compareModelVersions);
  if (!models.length) throw new Error(`没有可用的 ${series[0].toUpperCase() + series.slice(1)} 模型（推理档位 ${o.effort}）`);
  o.model = models[0].slug;
  feed(state, `${series} → ${o.model}（推理档位 ${o.effort}）`);
}
function buildAgyArgs(state, prompt, resume) {
  const args = ['-p', prompt, '--model', state.options.model, '--output-format', 'stream-json',
    '--dangerously-skip-permissions', '--add-dir', runDir(state.task)];
  for (const d of extraDirs(state)) args.push('--add-dir', d);
  if (!state.options.fullAccess) args.push('--sandbox');
  if (resume) args.push('--conversation', state.threadId);
  return args;
}

function newestMtime(state) {
  const dir = state.artifactsDir || runDir(state.task);
  let newest = 0;
  for (const p of [path.join(dir, 'progress.log'), path.join(dir, 'logs')]) {
    try {
      const st = fs.statSync(p);
      newest = Math.max(newest, st.mtimeMs);
      if (st.isDirectory()) for (const f of fs.readdirSync(p)) {
        if (/^turn-\d+\.(events\.jsonl|stderr\.log)$/.test(f)) continue;
        newest = Math.max(newest, fs.statSync(path.join(p, f)).mtimeMs);
      }
    } catch { /* not created yet */ }
  }
  return newest;
}

// Codex starts commands in their own process groups, so killing our group alone leaves renders running.
// Collect the whole tree before signalling: once codex dies its children are reparented and untraceable.
function processTree(rootPid, out = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })) {
  const children = new Map();
  for (const line of out.trim().split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const tree = [];
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    tree.push(pid);
    stack.push(...(children.get(pid) || []));
  }
  return tree;
}

// Both process discovery and nettop run asynchronously under one three-second deadline.
function sampleNetwork(rootPid, binary, signal) {
  const run = (file, args) => new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', signal, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
      (err, stdout) => err ? reject(err) : resolve(stdout));
  });
  return (async () => {
    const pids = processTree(rootPid, await run('ps', ['-A', '-o', 'pid=,ppid=']));
    const output = await run(binary, ['-P', '-L', '1', '-x', '-J', 'bytes_in', ...pids.flatMap((pid) => ['-p', String(pid)])]);
    let column = -1;
    let total = 0;
    let found = false;
    for (const line of output.split(/\r?\n/)) {
      const cells = line.split(',').map((cell) => cell.trim());
      if (cells.includes('bytes_in')) { column = cells.indexOf('bytes_in'); continue; }
      const pid = Number(cells[0].match(/\.(\d+)$/)?.[1]);
      if (column < 0 || !pids.includes(pid) || !/^\d+$/.test(cells[column] || '')) continue;
      total += Number(cells[column]);
      found = true;
    }
    return found ? total : null;
  })().catch(() => null);
}

async function killTree(rootPid) {
  if (!rootPid) return;
  let pids = [rootPid];
  try { pids = processTree(rootPid); } catch { /* fall back to the root */ }
  const signal = (sig) => { for (const pid of pids.toReversed()) { try { process.kill(pid, sig); } catch { /* gone */ } } };
  signal('SIGTERM');
  const deadline = Date.now() + 10_000;
  while (pids.some(pidAlive) && Date.now() < deadline) await sleep(50);
  signal('SIGKILL');
  const killDeadline = Date.now() + 5_000;
  while (pids.some(pidAlive) && Date.now() < killDeadline) await sleep(50);
}

// Without the sandbox, writes are bounded only by the brief, so each turn reports new git changes outside the task dir.
function gitChanges(root) {
  try { return new Set(execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean)); } catch { return new Set(); }
}

function outOfScope(before, after, state) {
  const relative = [state.options.cd, runDir(state.task), ...state.options.addDirs].map((d) => path.relative(state.options.gitRoot, d));
  if (relative.includes('')) return [];
  const allowed = relative.filter((d) => !d.startsWith('..')).map((d) => d + '/');
  return [...after].filter((line) => !before.has(line)).filter((line) => !allowed.some((a) => line.slice(3).startsWith(a)));
}

// One codex invocation. Resolves to { status: completed|stalled|timeout|retryable|fatal, error }.
function runTurn(state, prompt, review) {
  const isDsh = state.agent === 'dsh';
  const isAgy = state.agent === 'agy';
  const n = state.turns.length + 1;
  const dir = runDir(state.task);
  const files = {
    prompt: path.join(artifactFolder(state.task, 'briefs'), `turn-${n}.prompt.md`),
    events: path.join(artifactFolder(state.task, 'logs'), `turn-${n}.events.jsonl`),
    stderr: path.join(artifactFolder(state.task, 'logs'), `turn-${n}.stderr.log`),
    last: path.join(artifactFolder(state.task, 'reports'), `turn-${n}.last.txt`),
  };
  for (const topic of ['kickoff', 'report', 'review']) {
    fs.writeFileSync(path.join(dir, `turn-${n}.${topic}.md`), dispatchDocument(topic === 'report' ? 'report-template.md' : topic + '.md'));
  }
  const fullPrompt = prompt + protocolFooter(state, review);
  fs.writeFileSync(files.prompt, fullPrompt);
  const resume = Boolean(state.threadId);
  const turn = { n, resume, startedAt: now(), files };
  // Retries of this round resend the images; finish() clears them so the next send does not.
  if (state.pendingImages?.length) turn.images = state.pendingImages;
  state.turns.push(turn);
  state.intent = null;
  state.generatingSince = null;
  const nettop = process.env.FOREMAN_NETTOP || '/usr/bin/nettop';
  state.networkSampling = false;
  if (process.platform === 'darwin') {
    try { fs.accessSync(nettop, fs.constants.X_OK); state.networkSampling = true; } catch {}
  }
  activity(state, '启动中');
  state.lastActivityAt = turn.startedAt;
  feed(state, `▶ ${state.task} 第 ${n} 轮开始（${resume ? '接续会话' : '新会话'} · ${isDsh || isAgy ? `${agentName(state)} · ` : ''}${state.options.model}${displayEffort(state) ? ` · ${displayEffort(state)}` : ''}）`);

  // The sandbox already confines writes, and other sessions' edits would show up as false alarms.
  const gitBefore = state.options.fullAccess && state.options.gitRoot ? gitChanges(state.options.gitRoot) : null;
  return new Promise((resolve) => {
    const stderrFd = fs.openSync(files.stderr, 'a');
    const workerDepth = (Number(process.env.MATOU_FOREMAN_DEPTH) || 0) + 1;
    const child = spawn(isAgy ? AGY_BIN : isDsh ? DSH_BIN : CODEX_BIN, isAgy ? buildAgyArgs(state, fullPrompt, resume) : isDsh ? buildDshArgs(state, resume) : buildArgs(state, files.last, resume), {
      cwd: state.options.cd, detached: true, stdio: ['pipe', 'pipe', stderrFd],
      env: {
        ...process.env,
        MATOU_FOREMAN_DEPTH: String(workerDepth),
        MATOU_FOREMAN_PARENT_AGENT: state.agent || 'codex',
      },
    });
    fs.closeSync(stderrFd);
    state.pid = child.pid;
    state.status = 'running';
    saveState(state);
    log(`turn ${n} started (pid ${child.pid}, ${resume ? `resume ${state.threadId}` : 'new thread'})`);
    child.stdin.on('error', () => { /* reported via the child 'error' event */ });
    child.stdin.end(isAgy ? undefined : fullPrompt);

    const events = fs.createWriteStream(files.events);
    const started = Date.now();
    let lastOutput = Date.now();
    let lastNetwork = 0;
    let previousBytes = null;
    let eventVersion = 0;
    let latestActivity = '启动中';
    let sampling;
    let closed = false;
    const endGeneration = () => {
      if (state.generatingSince) {
        state.generatingSince = null;
        activity(state, latestActivity);
      }
    };
    let buffer = '';
    let completed = false;
    let dshFinal = false;
    let agyResult = false;
    let agyHasResponse = false;
    let agyResultTimer;
    const agyResponses = new Map();
    let spawnFailed = false;
    let failure = '';
    let lastError = '';
    let killedFor = '';
    let warnedAt = 0;
    let cleanup = Promise.resolve();
    const observeActivity = () => {
      const active = Math.max(lastOutput, lastNetwork, newestMtime(state), waitingHeartbeat(state));
      state.lastActivityAt = new Date(active).toISOString();
      if (warnedAt && active > warnedAt) {
        feed(state, `↺ ${state.task} 恢复活动：${state.activity || '启动中'}`);
        warnedAt = 0;
      }
      saveState(state);
      return active;
    };

    const handleLine = (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      eventVersion++;
      endGeneration();
      if (isAgy) {
        const step = ev.event === 'step_update' && ev.step_update;
        if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string') {
          const text = (agyResponses.get(step.step_index) || '') + step.text_delta;
          agyResponses.set(step.step_index, text);
          state.intent = short(text, 100);
          latestActivity = `说明：${state.intent}`;
        } else latestActivity = agyActivity(ev) || latestActivity;
        activity(state, latestActivity);
        if (ev.event === 'init' && ev.conversation_id && !state.threadId) {
          state.threadId = ev.conversation_id;
          saveState(state);
          log(`conversation ${ev.conversation_id}`);
        } else if (ev.event === 'result' && !agyResult) {
          agyResult = true;
          completed = /^(success|completed|ok)$/i.test(ev.result?.status || '');
          const response = ev.result?.response;
          agyHasResponse = typeof response === 'string' && Boolean(response.trim());
          if (agyHasResponse || completed) {
            fs.writeFileSync(files.last, agyHasResponse ? response : '（Antigravity 没有给出文字回复）');
          }
          if (!completed) {
            const error = ev.result?.error || ev.result?.status || 'Antigravity result without status';
            failure = typeof error === 'string' ? error : JSON.stringify(error);
          }
          // Some versions emit result but keep the process alive. The result remains authoritative.
          if (!closed) agyResultTimer = setTimeout(() => { cleanup = killTree(child.pid); }, AGY_RESULT_EXIT_MS);
        }
        return;
      }
      if (isDsh) {
        if (ev.type === 'text') state.intent = short(ev.text, 100);
        latestActivity = dshActivity(ev) || latestActivity;
        activity(state, latestActivity);
        if (ev.type === 'session' && ev.sessionId && !state.threadId) {
          state.threadId = ev.sessionId;
          saveState(state);
          log(`session ${ev.sessionId}`);
        } else if (ev.type === 'final') {
          dshFinal = true;
          completed = ev.reason?.kind === 'completed';
          if (completed) {
            fs.writeFileSync(files.last, typeof ev.text === 'string' && ev.text.trim() ? ev.text : '（DSH 没有给出文字回复）');
          } else {
            failure = JSON.stringify(ev.reason?.error || ev.reason || 'DSH final without reason');
          }
        } else if (ev.type === 'error') lastError = ev.message || '';
        return;
      }
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') state.intent = short(ev.item.text, 100);
      latestActivity = eventActivity(ev) || latestActivity;
      activity(state, latestActivity);
      if (ev.type === 'thread.started' && ev.thread_id && !state.threadId) {
        state.threadId = ev.thread_id;
        saveState(state);
        log(`thread ${ev.thread_id}`);
      } else if (ev.type === 'turn.completed') completed = true;
      else if (ev.type === 'turn.failed') failure = ev.error?.message || 'turn.failed';
      else if (ev.type === 'error') lastError = ev.message || '';
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      lastOutput = Date.now();
      events.write(chunk);
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        handleLine(line);
      }
      observeActivity();
    });

    const sample = async () => {
      if (sampling || closed || killedFor) return;
      const controller = new AbortController();
      sampling = controller;
      const version = eventVersion;
      const timeout = setTimeout(() => controller.abort(), 3000);
      const bytes = await sampleNetwork(child.pid, nettop, controller.signal);
      clearTimeout(timeout);
      sampling = null;
      if (closed || killedFor) return;
      const growth = bytes == null || previousBytes == null ? 0 : bytes >= previousBytes ? bytes - previousBytes : bytes;
      if (bytes != null) previousBytes = bytes;
      if (growth >= 2048 && version === eventVersion) {
        lastNetwork = Date.now();
        state.generatingSince ||= new Date(lastNetwork).toISOString();
        activity(state, `生成中 ${duration(lastNetwork - Date.parse(state.generatingSince))}${state.intent ? ` · ${state.intent}` : ''}`);
      } else endGeneration();
      observeActivity();
    };
    const stopSampling = () => {
      sampling?.abort();
      process.removeListener('SIGTERM', stopSampling);
      process.kill(process.pid, 'SIGTERM');
    };
    process.once('SIGTERM', stopSampling);
    const networkTimer = state.networkSampling ? setInterval(sample, 5000) : null;
    if (state.networkSampling) void sample();

    const mailboxTimer = setInterval(() => { scanMailbox(state); observeActivity(); }, 1000);
    const timer = setInterval(() => {
      if (isAgy && agyResult) return;
      const active = observeActivity();
      const quietMs = Date.now() - active;
      const quiet = quietDuration(quietMs);
      if (!warnedAt && Date.now() - active > state.options.warnMin * 60_000) {
        feed(state, `⏸ ${state.task} 已 ${quiet}没有动静${networkNote(state)}`);
        warnedAt = active;
      }
      if (Date.now() - started > state.options.maxMin * 60_000) killedFor = 'timeout';
      else if (Date.now() - active > state.options.idleMin * 60_000) killedFor = 'stalled';
      if (killedFor) {
        clearInterval(timer);
        log(`turn ${n} ${killedFor}: no activity for ${Math.round((Date.now() - active) / 1000)}s, elapsed ${Math.round((Date.now() - started) / 1000)}s; killing`);
        feed(state, killedFor === 'timeout'
          ? `⏱ ${state.task} 本轮超过 ${state.options.maxMin} 分钟，已停下，等待处理`
          : `✖ ${state.task} 连续 ${quiet}没有动静${networkNote(state)}，已结束本轮`);
        cleanup = killTree(child.pid);
      }
    }, POLL_MS);

    // A spawn failure (missing binary or cwd) must end this turn as fatal instead of crashing the runner.
    child.on('error', (err) => { spawnFailed = true; failure = `spawn failed: ${err.message}`; });

    child.on('close', async (code, signal) => {
      closed = true;
      if ((isDsh || isAgy) && buffer.trim()) handleLine(buffer);
      clearTimeout(agyResultTimer);
      process.removeListener('SIGTERM', stopSampling);
      clearInterval(networkTimer);
      sampling?.abort();
      endGeneration();
      clearInterval(timer);
      clearInterval(mailboxTimer);
      await cleanup;
      scanMailbox(state);
      state.waitingQuestions = [];
      state.waitingQuestionText = null;
      await new Promise((done) => events.end(done));
      turn.endedAt = now();
      turn.exit = code ?? signal;
      let quotaText = failure;
      if (isAgy && !(agyResult && completed)) {
        try { quotaText += '\n' + fs.readFileSync(files.stderr, 'utf8'); } catch { /* none */ }
      }
      let result;
      if (isAgy && agyResult && completed) result = { status: 'completed' };
      else if (isAgy && AGY_QUOTA.test(quotaText)) result = { status: 'fatal', error: `Antigravity 额度用完（${state.options.model}）：${quotaText.trim()}` };
      else if (killedFor) result = { status: killedFor, error: `${killedFor} (watchdog)` };
      else if (isAgy && agyResult && /Malformed function call/i.test(failure)) {
        if (agyHasResponse) {
          feed(state, `⚠ ${state.task} Antigravity 回复末尾的工具调用格式出错，已收下它写好的回复按完成处理；如果回复显示还没做完，用 send 让它接着做`);
          result = { status: 'completed' };
        } else result = { status: 'retryable', error: failure.slice(0, 1000) };
      } else if (!isAgy && completed && code === 0) result = { status: 'completed' };
      else {
        let stderrTail = '';
        try { stderrTail = fs.readFileSync(files.stderr, 'utf8').split('\n').filter((l) => !/failed to load skill/.test(l)).slice(-15).join('\n'); } catch { /* none */ }
        const msg = failure || lastError || stderrTail || `exit ${code ?? signal}`;
        const dshFatal = isDsh && (spawnFailed || /MISSING_CREDENTIAL/.test(msg));
        const dshUnexpected = isDsh && !dshFinal && !spawnFailed && !failure && !lastError;
        if (isAgy) {
          const unexpected = !agyResult && !spawnFailed;
          result = { status: spawnFailed || /invalid model selection/i.test(msg) || FATAL.test(msg) ? 'fatal' : unexpected || RETRYABLE.test(msg) ? 'retryable' : 'fatal',
            error: (unexpected ? `Antigravity 异常退出（未收到 result，exit ${code ?? signal}）：${stderrTail}` : msg).slice(0, 1000) };
        } else {
          result = { status: dshFatal || FATAL.test(msg) ? 'fatal' : RETRYABLE.test(msg) || dshUnexpected ? 'retryable' : 'fatal',
            error: (dshUnexpected ? `DSH 异常退出（未收到 final，exit ${code ?? signal}）：${msg}` : msg).slice(0, 1000) };
        }
      }
      turn.result = result.status;
      if (result.error) turn.error = result.error;
      const stray = gitBefore ? outOfScope(gitBefore, gitChanges(state.options.gitRoot), state) : [];
      if (stray.length) { turn.outOfScope = stray; feed(state, `⚠ ${state.task} 工作目录外出现新改动（也可能来自其他会话，请核对）：${stray.join(' | ')}`); log(`WARNING out-of-scope changes: ${stray.join(' | ')}`); }
      state.pid = null;
      saveState(state);
      log(`turn ${n} ended: ${result.status}${result.error ? ` — ${result.error.split('\n')[0]}` : ''}`);
      resolve(result);
    });
  });
}

async function runWithRetries(state, prompt) {
  const review = readReview(state.task, state.turns.at(-1)?.n);
  const o = state.options;
  for (let attempt = 0; ; attempt++) {
    const turnPrompt = attempt === 0 ? prompt
      : `上一轮因连接中断或超时没有完成。请先检查工作目录和 progress.log 的现状，不要重做已经完成的部分，然后继续完成下面这条要求：\n\n${prompt}`;
    const result = await runTurn(state, turnPrompt, review);
    if (result.status === 'completed') return finish(state, 'completed', 0);
    if (result.status === 'fatal') return finish(state, 'failed', 2, result.error);
    if (result.status === 'timeout') return finish(state, 'timeout', 4, result.error);
    if (attempt >= o.retries) return finish(state, 'failed', 3, `gave up after ${attempt + 1} attempts: ${result.error}`);
    const waitMin = o.backoffMin[Math.min(attempt, o.backoffMin.length - 1)];
    const reason = result.status === 'stalled' ? '卡住' : `繁忙或断线：${short(result.error, 120)}`;
    feed(state, `⚠ ${state.task} ${reason}；${waitMin} 分钟后第 ${attempt + 1}/${o.retries} 次重试`);
    state.status = 'waiting-retry';
    activity(state, `等待重试 ${attempt + 1}/${o.retries}（${waitMin} 分钟后）`);
    saveState(state);
    log(`retry ${attempt + 1}/${o.retries} in ${waitMin} min`);
    if (!o.agentStatusDir) await sleep(waitMin * 60_000);
    else {
      const deadline = Date.now() + waitMin * 60_000;
      while (Date.now() < deadline) {
        await sleep(Math.min(10_000, POLL_MS, deadline - Date.now()));
        saveState(state);
      }
    }
  }
}

async function finish(state, status, code, error) {
  state.waitingQuestions = [];
  state.waitingQuestionText = null;
  state.pendingImages = null;
  state.status = status;
  state.error = error || null;
  state.endedAt = now();
  state.exitCode = code;
  const text = finalText(state);
  let fed = appendFeed(state, text);
  let saved = saveState(state);
  if (publishAgentStatus) writeAgentStatus(state);
  for (let retry = 0; (!saved || !fed) && retry < 12; retry++) {
    await sleep(5000);
    if (!fed) fed = appendFeed(state, text);
    saved = saveState(state);
  }
  if (!saved || !fed) {
    console.error(`[foreman] 最终状态或 feed 写盘失败，重试 12 次后放弃（${persistenceError(state).code || persistenceError(state).feedCode}）`);
    return 1;
  }
  const last = state.turns.at(-1);
  console.log(JSON.stringify({ task: state.task, status, threadId: state.threadId, turns: state.turns.length, lastMessage: last?.files.last, outOfScope: last?.outOfScope ?? [], error: state.error }, null, 2));
  return code;
}

// Mailbox layout (all payloads are atomically renamed JSON files):
// questions/q-N.json: immutable question, number, turn, pid, waitMin, createdAt, noWait.
// answers/a-N.json, notes/n-N.json: immutable text and createdAt; notes have their own sequence.
// heartbeats/q-N.json: refreshed every 5 seconds; outcomes/q-N.json: answered/timedout.
// read/answer-N.json and read/note-N.json: delivery receipts shared by ask and inbox.
// .mailbox-lock/ serializes allocation, answers and delivery; owner.json permits dead-owner recovery.
// Only the supervisor reads these into state.mailboxSeen and publishes state/feed events.
function mailDir(task, kind) {
  const shared = ['questions', 'answers', 'notes', 'reviews'].includes(kind);
  return path.join(shared && artifactsDir ? artifactsDir : runDir(task), kind);
}
const mailPath = (task, kind, name) => path.join(mailDir(task, kind), `${name}.json`);
function atomicJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(value)); fs.renameSync(tmp, file); }
  finally { try { fs.unlinkSync(tmp); } catch {} }
}
function readJSON(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function mailFiles(task, kind) {
  const dir = mailDir(task, kind);
  try { return fs.readdirSync(dir).filter((f) => kind === 'notes' ? /^n-\d+\.json$/.test(f) : f.endsWith('.json')).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map((f) => path.join(dir, f)); }
  catch { return []; }
}
async function mailLock(task, fn) {
  const dir = path.join(runDir(task), '.mailbox-lock');
  for (;;) {
    try { fs.mkdirSync(dir); break; }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const owner = readJSON(path.join(dir, 'owner.json'));
      try {
        if (owner ? !pidAlive(owner.pid) : Date.now() - fs.statSync(dir).mtimeMs > 10_000) fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
      await sleep(25);
    }
  }
  try { atomicJSON(path.join(dir, 'owner.json'), { pid: process.pid }); return await fn(); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function ensureOpen(task) {
  const state = loadState(task);
  if (terminal(state)) throw new Error('任务已结束；请用 send 把回答连同后续要求发给它。');
  return state;
}
function waitTimeout(m) {
  return `等了 ${m} 分钟没有收到回答。
方向分歧、原意核对、要求升级给用户的问题，以及需要用户授权的操作：停下结束本轮，在交活报告里写明在等什么，不要按自己的倾向先做。其他不影响方向的小问题按提问时写的暂定做法继续，之后用 inbox 查看迟到的回答。`;
}
async function mailboxCommand(cmd, task, opts) {
  loadState(task);
  if (cmd === 'inbox') return mailLock(task, () => {
    const messages = [];
    for (const kind of ['answers', 'notes']) for (const file of mailFiles(task, kind)) {
      const msg = readJSON(file);
      const receipt = mailPath(task, 'read', `${kind === 'answers' ? 'answer' : 'note'}-${msg.n}`);
      if (!fs.existsSync(receipt)) messages.push({ ...msg, kind, receipt });
    }
    messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.n - b.n);
    if (!messages.length) console.log('没有新的回答或留言。');
    for (const msg of messages) {
      console.log(`${msg.kind === 'answers' ? `【回答 #${msg.n}】` : `【留言 ${msg.createdAt}】`}\n${msg.text}`);
      atomicJSON(msg.receipt, { at: now() });
    }
    return 0;
  });
  ensureOpen(task);
  const text = await readPrompt(opts.message);
  const entry = await mailLock(task, () => {
    const state = ensureOpen(task);
    if (cmd === 'answer') {
      const questions = mailFiles(task, 'questions').map(readJSON);
      const q = opts.number == null ? questions.find((q) => !fs.existsSync(mailPath(task, 'answers', `a-${q.n}`))) : questions.find((q) => q.n === opts.number);
      if (!q) throw new Error(opts.number == null ? '没有未回答的问题。' : `问题 #${opts.number} 不存在。`);
      const file = mailPath(task, 'answers', `a-${q.n}`);
      if (fs.existsSync(file)) throw new Error(`问题 #${q.n} 已回答。`);
      atomicJSON(file, { n: q.n, text, createdAt: now() });
      console.log(`已回答 #${q.n}`);
      return;
    }
    const kind = cmd === 'ask' ? 'questions' : 'notes';
    const n = Math.max(0, ...mailFiles(task, kind).map((file) => readJSON(file).n)) + 1;
    const value = { n, text, createdAt: now(), turn: state.turns.length, pid: process.pid,
      noWait: Boolean(opts.noWait), waitMin: opts.waitMin ?? state.options.askWaitMin ?? DEFAULTS.askWaitMin };
    if (cmd === 'ask' && !opts.noWait) atomicJSON(mailPath(task, 'heartbeats', `q-${n}`), { at: now(), pid: process.pid });
    atomicJSON(mailPath(task, kind, `${cmd === 'ask' ? 'q' : 'n'}-${n}`), value);
    return value;
  });
  if (cmd === 'answer') return 0;
  if (cmd === 'note') { console.log('已留言'); return 0; }
  if (opts.noWait) { console.log('已记录，先按你写的倾向继续；回答会出现在 inbox 里。'); return 0; }
  const { n, waitMin } = entry;
  const heartbeat = () => atomicJSON(mailPath(task, 'heartbeats', `q-${n}`), { at: now(), pid: process.pid });
  const timer = setInterval(heartbeat, 5000);
  try {
    for (;;) {
      const done = await mailLock(task, () => {
        const answer = readJSON(mailPath(task, 'answers', `a-${n}`));
        if (answer) {
          process.stdout.write(answer.text);
          atomicJSON(mailPath(task, 'read', `answer-${n}`), { at: now() });
          atomicJSON(mailPath(task, 'outcomes', `q-${n}`), { status: 'answered' });
          return true;
        }
        if (Date.now() - Date.parse(entry.createdAt) >= waitMin * 60_000) {
          atomicJSON(mailPath(task, 'outcomes', `q-${n}`), { status: 'timedout' });
          console.log(waitTimeout(waitMin));
          return true;
        }
        return false;
      });
      if (done) return 0;
      await sleep(100);
    }
  } finally { clearInterval(timer); }
}
function pendingQuestions(state) {
  return mailFiles(state.task, 'questions').map(readJSON).filter((q) => {
    if (q.noWait || q.turn !== state.turns.length || fs.existsSync(mailPath(state.task, 'answers', `a-${q.n}`)) || fs.existsSync(mailPath(state.task, 'outcomes', `q-${q.n}`))) return false;
    const hb = readJSON(mailPath(state.task, 'heartbeats', `q-${q.n}`));
    return hb && Date.now() - Date.parse(hb.at) < 7500 && pidAlive(hb.pid);
  });
}
// A live heartbeat lease counts as activity between the five-second refreshes,
// even when the configured idle threshold is shorter than five seconds.
function waitingHeartbeat(state) { return pendingQuestions(state).length ? Date.now() : 0; }
function scanMailbox(state) {
  const seen = state.mailboxSeen ||= {};
  const publish = (key, message) => { if (!seen[key]) { feed(state, message); seen[key] = true; } };
  for (const file of mailFiles(state.task, 'questions')) {
    const q = readJSON(file);
    const chars = Array.from(q.text);
    const text = chars.length > 3000 ? chars.slice(0, 3000).join('') + `…（完整内容见 ${file}）` : q.text;
    publish(`q-${q.n}`, `❓ ${state.task} 提问 #${q.n}${q.noWait ? `（不阻塞，${agentName(state)} 先按自己的倾向继续）` : ''}：${text}`);
    const outcome = readJSON(mailPath(state.task, 'outcomes', `q-${q.n}`));
    if (outcome?.status === 'timedout') publish(`timeout-${q.n}`, `⏳ ${state.task} #${q.n} 等了 ${q.waitMin} 分钟没有回答，${agentName(state)} 按约定处理`);
    if (fs.existsSync(mailPath(state.task, 'answers', `a-${q.n}`))) publish(`a-${q.n}`, `💬 ${state.task} #${q.n} 已收到回答`);
  }
  for (const file of mailFiles(state.task, 'notes')) publish(`note-${path.basename(file)}`, `✉ ${state.task} 已收到留言`);
  const waiting = pendingQuestions(state);
  const wasWaiting = state.waitingQuestions?.length;
  state.waitingQuestions = waiting.map((q) => q.n);
  state.waitingQuestionText = waiting.length ? short(waiting[0].text, 100) : null;
  if (waiting.length) state.activity = `等待回答 #${waiting[0].n}`;
  else if (wasWaiting) state.activity = '继续工作';
  saveState(state);
}

// A short-lived session leader owns PID publication. Its exit reparents the
// supervisor before start/send begins watching; no terminal or pipe is inherited.
async function detachSupervisor(task) {
  let child;
  let fd;
  try {
    fd = fs.openSync(path.join(runDir(task), 'supervisor.log'), 'a');
    child = spawn(process.execPath, [SCRIPT, '_supervise', task], {
      detached: true, stdio: ['ignore', fd, fd],
    });
    fs.closeSync(fd);
    fd = undefined;
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    const state = loadState(task);
    state.supervisorPid = child.pid;
    saveState(state);
    await new Promise((resolve, reject) => process.send({ pid: child.pid }, (err) => err ? reject(err) : resolve()));
    child.unref();
    process.disconnect();
    return 0;
  } catch (err) {
    if (fd != null) fs.closeSync(fd);
    if (child?.pid) await killTree(child.pid);
    if (process.connected) process.disconnect();
    throw err;
  }
}

async function launchSupervisor(task) {
  const launcher = spawn(process.execPath, [SCRIPT, '_detach', task], {
    detached: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let pid;
  let error = '';
  launcher.stderr.on('data', (chunk) => { error += chunk; });
  launcher.on('message', (message) => { if (Number.isInteger(message?.pid) && message.pid > 0) pid = message.pid; });
  await new Promise((resolve, reject) => {
    launcher.once('error', reject);
    launcher.once('close', (code) => code === 0 && pid ? resolve() : reject(new Error(error.trim() || 'Could not detach supervisor')));
  });
}

async function main() {
  const { cmd, task, opts } = parseArgs(process.argv.slice(2));
  if (cmd === 'config') {
    const config = readDefaultsConfig();
    const roles = readMatouRolesConfig(config.defaults.agent);
    const defaultRole = roles?.version === 2 ? defaultV2Role(roles) : null;
    const agent = defaultRole?.agent ?? roles?.defaultAgent ?? config.defaults.agent ?? 'codex';
    const defaults = { agent, ...configuredDefaults(config.defaults, agent, config.ignored, roles, defaultRole) };
    if (defaultRole) defaults.role = defaultRole.name;
    if (roles) {
      defaults.allowSubDispatch = roles.allowSubDispatch;
      if (agent === 'codex') defaults.serviceTier = resolveCodexServiceTier(defaults, process.env);
    }
    console.log(JSON.stringify({ ...config, defaults, ...(roles ? { matouRolesPath: roles.path } : {}) }, null, 2));
    return 0;
  }
  if (cmd === 'models') {
    if (opts.agent === 'agy') throw new Error('Antigravity 不使用 Codex 模型目录；请用 agy models 查看');
    if (opts.agent === 'dsh') throw new Error('DSH 不使用 Codex 模型目录；start --agent dsh --model 可用 flash、pro 或型号名');
    const effort = opts.effort || DEFAULTS.effort;
    // Share a single live catalog across the resolutions printed by this command.
    let catalog;
    const getCatalog = () => catalog ||= modelCatalog();
    const requests = opts.model == null ? ['best', DEFAULTS.model] : [opts.model];
    for (const [index, raw] of requests.entries()) {
      const request = modelKeyword(raw);
      if (!request) {
        printModels(await getCatalog(), effort);
        console.log(`${raw} → ${raw}（推理档位 ${effort}）（显式型号）`);
        continue;
      }
      const result = await resolveModel(request, effort, console.log, { showTable: index === 0, refresh: opts.refreshModels, getCatalog });
      console.log(`${request} → ${result.model}（推理档位 ${effort}）${result.cached ? `（来自缓存，${result.at} 解析）` : '（刚刚解析）'}`);
    }
    return 0;
  }
  if (cmd === 'roles') {
    const legacyAgent = readDefaultsConfig().defaults.agent;
    const roles = readMatouRolesConfig(legacyAgent);
    if (!roles) {
      console.log('当前未配置 Matou 自定义 Agent 生态位，按内置 SKILL.md 默认分工执行。');
      return 0;
    }
    console.log(formatMatouRolesMarkdown(roles, roles.defaultAgent || legacyAgent || 'codex'));
    return 0;
  }
  if (cmd === 'guide') {
    if (task === 'brief' || task === 'report') {
      process.stdout.write(dispatchDocument(task + '-template.md'));
      return 0;
    }
    if (task === 'kickoff' || task === 'review') {
      process.stdout.write(dispatchDocument(task + '.md'));
      return 0;
    }
    const files = {
      parallel: 'parallel.md',
      reference: 'reference.md',
    };
    const file = task ? files[task] : 'SKILL.md';
    let content = fs.readFileSync(path.join(SKILL_DIR, file), 'utf8');
    if (!task) {
      content += `\n## 当前协作手册\n\n${dispatchDocument('handbook.md')}\n`;
      const legacyAgent = readDefaultsConfig().defaults.agent;
      const roles = readMatouRolesConfig(legacyAgent);
      if (roles) {
        const defaultAgent = roles.defaultAgent || legacyAgent || 'codex';
        content = `${content.trimEnd()}\n\n${formatMatouRolesMarkdown(roles, defaultAgent)}\n`;
      }
    }
    process.stdout.write(content);
    return 0;
  }
  if (cmd === 'status' && task == null) {
    const rows = [];
    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const state = readJSON(path.join(root, entry.name, 'state.json'));
        if (state) rows.push([entry.name, state.status, state.agent || 'codex'].join('\t'));
      }
    }
    console.log(rows.sort().join('\n') || '暂无任务');
    return 0;
  }
  if (!['guideForTurn', 'review', 'start', 'send', 'resume', 'watch', 'status', 'stop', 'ask', 'answer', 'note', 'inbox', 'transcript', '_supervise', '_detach'].includes(cmd) || task == null) throw new Error(usage);
  if (!task || task.startsWith('.') || /[\s\p{White_Space}'"`/\\\0]/u.test(task) || Array.from(task).length > 40) {
    throw new Error('任务名不能包含空格、引号或斜杠，最长 40 个字');
  }
  selectTask(task);
  if (cmd === 'guideForTurn') {
    process.stdout.write(fs.readFileSync(path.join(runDir(task), `turn-${opts.round}.${opts.topic}.md`), 'utf8'));
    return 0;
  }
  if (cmd === 'review') return reviewTurn(task, opts);
  if (cmd === 'transcript') return printTranscript(task, opts);
  if (['ask', 'answer', 'note', 'inbox'].includes(cmd)) return mailboxCommand(cmd, task, opts);
  if (cmd === 'watch') return watch(task, undefined, opts.watchMin);
  if (cmd === '_detach') return detachSupervisor(task);
  if (cmd === '_supervise') {
    publishAgentStatus = true;
    // The launcher owns the initial PID publication; never overwrite it with a stale snapshot.
    let state = loadState(task);
    if (opts.internalStop) {
      registerCrashHandlers(state);
      state.pid = null;
      return finish(state, 'stopped', 5);
    }
    while (state.supervisorPid !== process.pid) { await sleep(20); state = loadState(task); }
    registerCrashHandlers(state);
    state.options = { ...DEFAULTS, ...state.options };
    saveState(state);
    return runWithRetries(state, fs.readFileSync(state.pendingPrompt, 'utf8'));
  }

  if (cmd === 'status') {
    const s = loadState(task);
    heal(s);
    const idle = s.lastActivityAt ? Math.round((Date.now() - Date.parse(s.lastActivityAt)) / 1000) : null;
    const last = s.turns.at(-1);
    let lastMsg = '';
    try { lastMsg = fs.readFileSync(last.files.last, 'utf8').slice(0, 2000); } catch { /* none yet */ }
    console.log(JSON.stringify({ task, workDir: s.options.cd, artifactsDir: s.artifactsDir || runDir(task), agent: s.agent || 'codex', ...(s.roleName ? { role: s.roleName } : {}), model: s.options.model, effort: displayEffort(s), status: s.status, review: s.status === 'completed' ? readReview(task, last?.n) ?? { verdict: 'pending' } : undefined, alive: pidAlive(s.pid), idleSeconds: idle, threadId: s.threadId, turns: s.turns.map((t) => ({ n: t.n, result: t.result ?? 'running', error: t.error })), error: s.error }, null, 2));
    if (lastMsg) console.log(`\n--- last message ---\n${lastMsg}`);
    return 0;
  }
  if (cmd === 'stop') {
    const s = loadState(task);
    heal(s);
    if (pidAlive(s.supervisorPid)) {
      try { process.kill(s.supervisorPid, 'SIGTERM'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
      while (pidAlive(s.supervisorPid)) await sleep(50);
    }
    await killTree(s.pid);
    // Keep feed.log single-writer: even stop is published by an internal supervisor.
    const fd = fs.openSync(path.join(runDir(task), 'supervisor.log'), 'a');
    const publisher = spawn(process.execPath, [fileURLToPath(import.meta.url), '_supervise', task, '--_stop'], {
      stdio: ['ignore', fd, fd],
    });
    fs.closeSync(fd);
    await new Promise((resolve, reject) => {
      publisher.once('error', reject);
      publisher.once('close', (code) => code === 5 ? resolve() : reject(new Error('Could not publish stopped state')));
    });
    return 0;
  }

  const previousState = cmd === 'start' ? null : loadState(task);
  if (previousState) heal(previousState);
  const configDefaults = cmd === 'start' ? readDefaultsConfig().defaults : {};
  const roles = readMatouRolesConfig(configDefaults.agent);
  let selectedRole = null;
  let agent;
  if (cmd === 'start') {
    if (opts.role) {
      const catalogList = roles?.version === 2
        ? roles.roles
        : roles?.version === 1
          ? roles.agents.map((a) => ({
            id: a.id,
            name: AGENT_DISPLAY_NAMES[a.id] || a.id,
            enabled: a.enabled !== false,
            mode: a.mode === 'explicit' ? 'explicit' : 'auto',
            agent: a.id,
            model: a.model || defaultAgentParams(a.id).model,
            effort: a.effort || defaultAgentParams(a.id).effort,
            speed: a.speed,
            role: typeof a.role === 'string' ? a.role : '',
          }))
          : BUILTIN_PRESET_ROLES;
      selectedRole = findRoleInList(catalogList, opts.role);
      if (!selectedRole) throw new Error(`未找到岗位「${opts.role}」，请运行 foreman roles 查看可用岗位。`);
      if (!selectedRole.enabled) throw new Error(`岗位「${selectedRole.name}」已在 Matou 派活设置中停用，禁止派活。`);
      if (opts.agent && opts.agent !== selectedRole.agent) {
        throw new Error(`岗位「${selectedRole.name}」绑定的执行工具是 ${selectedRole.agent}，与 --agent ${opts.agent} 冲突。`);
      }
      agent = selectedRole.agent;
    } else if (opts.agent) {
      agent = opts.agent;
      if (roles?.version === 2) {
        if (!roles.roles.some((r) => r.enabled && r.agent === agent)) {
          throw new Error(`Agent ${agentName({ agent })} 已在 Matou 派活设置中停用，禁止派活。`);
        }
        selectedRole = findV2RoleForAgent(roles, agent);
      } else {
        const targetRole = roles?.agents?.find((a) => a.id === agent);
        if (targetRole && targetRole.enabled === false) {
          throw new Error(`Agent ${agentName({ agent })} 已在 Matou 派活设置中停用，禁止派活。`);
        }
      }
    } else if (roles?.version === 2) {
      selectedRole = defaultV2Role(roles);
      agent = selectedRole?.agent ?? roles.defaultAgent ?? 'codex';
      if (!selectedRole || !roles.roles.some((r) => r.enabled && r.agent === agent)) {
        throw new Error(`Agent ${agentName({ agent })} 已在 Matou 派活设置中停用，禁止派活。`);
      }
    } else {
      agent = roles?.defaultAgent ?? configDefaults.agent ?? 'codex';
      const targetRole = roles?.agents?.find((a) => a.id === agent);
      if (targetRole && targetRole.enabled === false) {
        throw new Error(`Agent ${agentName({ agent })} 已在 Matou 派活设置中停用，禁止派活。`);
      }
    }
    const depth = Number(process.env.MATOU_FOREMAN_DEPTH) || 0;
    const parentAgent = process.env.MATOU_FOREMAN_PARENT_AGENT || '';
    const targetV1Role = roles?.version === 1 ? roles.agents.find((a) => a.id === agent) : null;
    const canReceiveSubtask = roles
      ? roles.version === 1 && roles.allowSubDispatch && Boolean(parentAgent) && agent !== parentAgent && isAutoDispatchRole(targetV1Role)
      : parentAgent === 'codex' && agent === 'dsh';
    if (depth >= 1 && (depth !== 1 || !canReceiveSubtask)) {
      throw new Error('当前会话是 foreman 派出的执行者，禁止再次派活（防止递归套娃或已关闭二次转包）。');
    }
  } else {
    agent = previousState.agent || 'codex';
    if (opts.role) {
      const q = opts.role.toLowerCase();
      const same = (previousState.roleId && previousState.roleId.toLowerCase() === q)
        || (previousState.roleName && previousState.roleName.toLowerCase() === q);
      if (!same) throw new Error(`任务已绑定原有岗位，续跑不能更换 --role ${opts.role}。`);
    }
  }
  if (opts.agent && opts.agent !== agent) throw new Error(`Task ${task} uses --agent ${agent}; cannot switch agents on resume.`);
  if (agent === 'codex') checkUserConfig(task);
  let state;
  let prompt;
  if (cmd === 'start') {
    if (!opts.cd) throw new Error(usage);
    if (!fs.existsSync(opts.cd) || !fs.statSync(opts.cd).isDirectory()) throw new Error(`Work dir does not exist: ${opts.cd}`);
    if (fs.existsSync(statePath(task))) throw new Error(`Task ${task} already exists; use resume or pick a new name.`);
    const { brief, message, speed, transcript, images, agent: _agent, role: _role, ...rest } = opts;
    state = { task, agent, createdAt: now(), status: 'new', threadId: null, pid: null, turns: [], options: {
      ...configuredDefaults(configDefaults, agent, [], roles, selectedRole), fullAccess: true, ...rest,
    } };
    if (selectedRole) {
      state.roleId = selectedRole.id;
      state.roleName = selectedRole.name;
      state.roleText = selectedRole.role;
    }
    if (transcript) state.transcriptPath = transcript;
    if (!roles) state.options.allowDshSubDispatch = true;
    if (agent === 'codex' && speed != null) state.options.speedOverride = speed;
    try { state.options.gitRoot = execFileSync('git', ['-C', opts.cd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { state.options.gitRoot = null; }
    prompt = await readPrompt(brief);
  } else if (cmd === 'resume' || cmd === 'send') {
    state = previousState;
    if (pidAlive(state.supervisorPid) || pidAlive(state.pid)) throw new Error(`Task ${task} 仍在运行 (still running).`);
    if (!state.threadId) throw new Error(`Task ${task} has no thread id yet; start it again under a new name.`);
    let matchedV2Role = null;
    if (roles) {
      for (const key of SUPERVISION_FIELDS) if (roles[key] != null) state.options[key] = roles[key];
      if (roles.version === 2) {
        const hadRole = Boolean(state.roleId || state.roleName);
        const exact = (state.roleId ? findRoleInList(roles.roles, state.roleId) : null)
          || (state.roleName ? findRoleInList(roles.roles, state.roleName) : null);
        const validExact = exact && exact.agent === agent ? exact : null;
        matchedV2Role = validExact || findV2RoleForAgent(roles, agent);
        const refreshFrom = validExact || (!hadRole ? matchedV2Role : null);
        if (refreshFrom) {
          state.roleId = refreshFrom.id;
          state.roleName = refreshFrom.name;
          state.roleText = refreshFrom.role;
        }
      }
    }
    for (const k of [...SUPERVISION_FIELDS, 'warnMin', 'backoffMin', 'model', 'effort']) if (opts[k] != null) state.options[k] = opts[k];
    if (agent === 'codex') {
      if (roles) {
        const speedRole = roles.version === 2 ? matchedV2Role : roles.agents.find((a) => a.id === 'codex');
        state.options.serviceTier = codexRoleSpeed(speedRole);
      }
      if (opts.speed != null) state.options.speedOverride = opts.speed;
    }
    if (opts.model != null) delete state.options.modelRequest;
    if (opts.fullAccess != null) state.options.fullAccess = opts.fullAccess;
    prompt = await readPrompt(opts.message);
  } else {
    throw new Error(usage);
  }
  state.agent = agent;
  state.pendingImages = opts.images ?? null;
  if (roles) state.options.subDispatchPeers = configuredSubDispatchPeers(roles, agent);
  else delete state.options.subDispatchPeers;
  const agentStatusDir = process.env.MATOU_AGENT_STATUS_DIR;
  if (agentStatusDir && path.isAbsolute(agentStatusDir)) state.options.agentStatusDir = agentStatusDir;
  fs.mkdirSync(runDir(task), { recursive: true });
  const offset = feedSize(task);
  if (cmd === 'start') {
    let template;
    try { template = dispatchDocument('brief-template.md'); }
    catch { /* A failed check must not silently replace the user's template. */ }
    const notice = template ? fieldNotice('交代书', template, prompt) : '无法读取交代书模板，请核对原始交代。';
    if (notice) feed(state, `⚠ ${notice}`);
  }
  if (agent === 'dsh') configureDsh(state);
  else if (agent === 'agy') {
    let request = cmd === 'start' ? state.options.model : opts.model;
    let resolveSeries = false;
    const effortError = () => new Error(`${state.options.model} 没有可单独指定的推理档位；要指定档位请同时写 --model hydrogen、argon 或 carbon，也支持 neon、flash、claude-opus-5-5 和 claude-sonnet-5-5`);
    if (opts.effort != null && request != null && ![...AGY_SERIES, ...AGY_EFFORT_FAMILIES].includes(request.toLowerCase())) throw effortError();
    if (cmd !== 'start' && request == null && opts.effort != null) {
      const previousFamily = state.options.modelRequest;
      request = AGY_EFFORT_FAMILIES.includes(previousFamily) ? previousFamily
        : /^gemini-\d+(?:\.\d+)*-([a-z0-9]+(?:-[a-z0-9]+)*)-(?:low|medium|high|xhigh)$/.exec(state.options.model)?.[1];
      if (!request) throw effortError();
      resolveSeries = true;
    }
    await configureAgy(state, request, resolveSeries);
  }
  else {
    // Share the live catalog, including a failed request, across both resolutions.
    let catalog;
    const getCatalog = () => catalog ||= modelCatalog();
    const resolutionOptions = { refresh: opts.refreshModels || cmd !== 'start', getCatalog };
    const request = modelKeyword(state.options.modelRequest || state.options.model);
    if (request) {
      const result = await resolveModel(request, state.options.effort, (message) => feed(state, message), resolutionOptions);
      state.options.model = result.model;
      state.options.modelRequest = request;
      feed(state, `${request} → ${result.model}（推理档位 ${state.options.effort}）`);
    }
    delete state.options.terraModel;
    if (modelInfo({ slug: state.options.model }).series !== 'terra') {
      try {
        const result = await resolveModel('terra', state.options.effort, (message) => feed(state, message), resolutionOptions);
        state.options.terraModel = result.model;
        feed(state, `界面操作子代理 → ${result.model}（推理档位 ${state.options.effort}）`);
      } catch {
        feed(state, '⚠ 没有可用的 terra 系列模型，本任务不派 terra 子代理');
      }
    }
  }
  state.error = null;
  state.endedAt = null;
  state.exitCode = null;
  state.runStartedAt = now();
  state.lastActivityAt = state.runStartedAt;
  state.activityAt = state.runStartedAt;
  state.activity = '启动中';
  state.status = 'new';
  state.supervisorPid = null;
  prepareMaterials(state, cmd === 'start');
  state.pendingPrompt = path.join(artifactFolder(task, 'briefs'), `run-${state.turns.length + 1}.prompt.md`);
  fs.writeFileSync(state.pendingPrompt, prompt);
  // A concurrent start from another project must never replace an existing task.
  if (cmd === 'start') fs.writeFileSync(statePath(task), JSON.stringify(state, null, 2), { flag: 'wx' });
  else saveState(state);
  try {
    await launchSupervisor(task);
  } catch (err) {
    const failed = loadState(task);
    await killTree(failed.supervisorPid);
    await killTree(failed.pid);
    failed.status = 'failed';
    failed.exitCode = 1;
    failed.error = `Supervisor launch failed: ${err.message}`;
    failed.endedAt = now();
    failed.supervisorPid = null;
    failed.pid = null;
    saveState(failed);
    throw err;
  }
  return opts.noWatch ? 0 : watch(task, offset, opts.watchMin);
}

async function readPrompt(file) {
  if (file) return fs.readFileSync(file, 'utf8');
  if (process.stdin.isTTY) throw new Error(usage);
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  const trimmed = text.trim();
  if (!trimmed) throw new Error(usage);
  if (trimmed.length < 500 && /^(\$\([^\n]*\)|`[^\n]*`)$/.test(trimmed)) {
    throw new Error(`交代书没有被展开：只收到「${trimmed}」这样的命令文本。heredoc 写成 <<'EOF' 时 shell 不会展开 $(...)，请改用 --brief <文件>，或把正文直接写进 heredoc。`);
  }
  return text;
}

main().then((code) => { process.exitCode = code; }, (err) => {
  if (crashHandler) return crashHandler(err);
  console.error(err.message);
  process.exitCode = 1;
});
