/**
 * FUA (Fully Useful Assistant) — token/context governor, persistent project
 * memory, and anti-hallucination evidence for DeepSeek Harness long tasks.
 *
 * Design constraints:
 * - additive only: one plugin row, no service replacement, no monkey-patching;
 * - zero runtime imports from DSH packages, so the plugin keeps loading across
 *   DSH releases and does not fight other plugins for dependency versions;
 * - every hook is failure-contained: a FUA bug must never break a tool call.
 *
 * @module dsh-fua-almighty-plugin
 */

import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

export const name = 'fua-almighty'

/** Services this plugin reads. Both are core DSH services. */
export const inject = ['tools', 'systemPrompt']

const TOOL_NAME = 'fua'
const SECTION_NAME = 'FUA_GOVERNOR'
const CHECKPOINT_CONTEXT = 'FUA_CHECKPOINT'
const BUDGET_CONTEXT = 'FUA_BUDGET'

const ACTIONS = ['status', 'remember', 'recall', 'checkpoint', 'verify', 'forget']

const DEFAULTS = {
  /** Directory for memory, checkpoints, spills, and budget state. */
  memoryDir: '.dsh-fua',
  /** Tool results longer than this many characters are compacted. */
  maxToolResultChars: 4000,
  /** Per-tool overrides; a value of 0 disables compaction for that tool. */
  toolLimits: {
    read: 8000,
    ops_read_files: 8000,
    ops_inspect_local_file: 8000,
    run_code: 6000,
    ops_bash: 4500,
    web_fetch: 6000,
    web_search: 4000,
    grep: 4000,
    ops_grep: 4000,
  },
  /** Never compact these tools. */
  excludeTools: ['fua', 'todo_write'],
  /** Keep this many recent results for identical-output deduplication. */
  dedupeWindow: 12,
  /** Manual checkpoint text is capped to this many characters in the prompt. */
  checkpointPromptChars: 600,
  /** Default recall size. */
  recallLimit: 8,
  /** Session budget in CNY. */
  budgetCny: 5,
  /** Price per million uncached input tokens (CNY). */
  inputCnyPerM: 2,
  /** Price per million cache-read input tokens (CNY). */
  cachedInputCnyPerM: 0.2,
  /** Price per million cache-write input tokens (CNY). */
  cacheWriteCnyPerM: 2,
  /** Price per million output tokens (CNY). */
  outputCnyPerM: 3,
  /** Show a budget warning above this fraction of the budget (1.0 = at the cap). */
  budgetWarnRatio: 1.0,
  /** Deny non-read tools after the budget is exhausted. Off by default. */
  hardStop: false,
  /** Tools still allowed when hardStop is active. */
  hardStopAllow: ['fua', 'read', 'ops_read_files', 'ops_inspect_local_file', 'grep', 'ops_grep', 'glob', 'ops_glob', 'stat', 'ops_stat'],
  /** Deny edit on an existing file that this session has not read. */
  requireReadBeforeEdit: false,
  /** Maximum memory rows retained when the log is compacted. */
  maxMemoryEntries: 2000,
  /** Compact the memory log above this size in bytes. */
  maxMemoryBytes: 2_000_000,
  /** Keep at most this many spill files; 0 disables pruning. */
  maxSpillFiles: 200,
}

const SECTION_TEXT = [
  'FUA governor is active. It keeps durable project memory and fights context loss.',
  '- Start a long task with fua action="recall" query="<task>"; checkpoint at milestones with action="checkpoint".',
  '- Record durable facts with action="remember" and a source. Verify a completion claim with action="verify" (claim, method, result, evidence).',
  '- Tool outputs may be compacted; the text names a full-output file. Never invent omitted content: read that file, re-run narrowly, or ask.',
  '- Read a file before editing it; prefer fresh evidence over memory; mark uncertain facts instead of asserting them.',
].join('\n')

const TOOL_DESCRIPTION = [
  'FUA governor for long tasks: persistent project memory plus anti-hallucination evidence.',
  'action=status|remember|recall|checkpoint|verify|forget.',
  'remember(key,value,source,confidence,tags); recall(query,limit); checkpoint(summary,next,files,open);',
  'verify(claim,method,result,evidence); forget(key). Use recall at task start and after compaction,',
  'checkpoint at milestones, verify before saying work is done. Memory is project-wide and survives sessions.',
].join(' ')

/* ------------------------------------------------------------------ */
/* small utilities                                                     */
/* ------------------------------------------------------------------ */

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function str(value, max = 8000) {
  if (typeof value !== 'string') return ''
  return value.length > max ? value.slice(0, max) : value
}

function oneLine(value, max = 240) {
  return str(value, max).replace(/\s+/g, ' ').trim()
}

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g

/** Cheap token estimate: CJK ~1 token/char, other text ~4 chars/token. */
function estimateTokens(text) {
  if (!text) return 0
  const cjk = (text.match(CJK_RE) || []).length
  return Math.ceil(cjk + (text.length - cjk) / 4)
}

function stripAnsi(text) {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

function hashText(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 24)
}

function safeId(value) {
  const id = String(value ?? 'default').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 96)
  return id || 'default'
}

function sessionIdOf(session) {
  try {
    if (typeof session === 'string' && session) return safeId(session)
    if (session && typeof session === 'object' && session.id !== undefined) return safeId(session.id)
  } catch {
    /* fall through */
  }
  return 'default'
}

function cny(value) {
  return '¥' + value.toFixed(4)
}

function age(ts) {
  const diff = Date.now() - ts
  if (!Number.isFinite(diff) || diff < 0) return 'just now'
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return minutes + 'm ago'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + 'h ago'
  return Math.floor(hours / 24) + 'd ago'
}

function uniqueStrings(value, limit = 20, max = 400) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    const text = oneLine(item, max)
    if (text && !out.includes(text)) out.push(text)
    if (out.length >= limit) break
  }
  return out
}

/* ------------------------------------------------------------------ */
/* text compaction                                                     */
/* ------------------------------------------------------------------ */

/**
 * Compact a long tool output while preserving the evidence a model actually
 * needs: the head (what started), the tail (latest state), and every
 * error-looking line from the middle. The caller writes the full text to a
 * spill file and names that path.
 */
function compactText(text, maxChars, headLines = 40, tailLines = 25) {
  const normalized = stripAnsi(text).replace(/\r\n/g, '\n')
  if (normalized.length <= maxChars) {
    return { text: normalized, compacted: false, omittedLines: 0, omittedChars: 0 }
  }

  const lines = normalized.split('\n')
  const markerReserve = 220
  const budget = Math.max(600, maxChars - markerReserve)
  const headBudget = Math.floor(budget * 0.58)
  const tailBudget = Math.floor(budget * 0.27)
  const errorBudget = budget - headBudget - tailBudget

  const take = (source, count, limit) => {
    const out = []
    let used = 0
    for (const line of source) {
      if (out.length >= count) break
      const cost = line.length + 1
      if (used + cost > limit) break
      out.push(line)
      used += cost
    }
    return out
  }

  const head = take(lines.slice(0, Math.max(headLines, 20)), Math.max(headLines, 20), headBudget)
  const tail = take(lines.slice(-Math.max(tailLines, 12)), Math.max(tailLines, 12), tailBudget)

  const headSet = new Set(head)
  const tailSet = new Set(tail)
  const errorRe = /\b(error|err|fail(?:ed|ure)?|exception|traceback|fatal|panic|denied|refused|not found|no such file|cannot|can't|invalid|timeout|timed out|warning|warn)\b/i
  const middle = lines.filter((line, index) => {
    if (index < head.length) return false
    if (index >= lines.length - tail.length) return false
    if (headSet.has(line) || tailSet.has(line)) return false
    return errorRe.test(line)
  })
  const errors = take(middle, 24, errorBudget)

  const omittedLines = Math.max(0, lines.length - head.length - tail.length - errors.length)
  const omittedChars = Math.max(0, normalized.length - head.join('\n').length - tail.join('\n').length - errors.join('\n').length)

  const parts = []
  parts.push('[FUA compacted output]')
  parts.push('[kept: head ' + head.length + ' lines, tail ' + tail.length + ' lines, ' + errors.length + ' error lines]')
  parts.push('[omitted: ' + omittedLines + ' lines / ~' + omittedChars + ' chars]')
  parts.push('')
  parts.push(...head)
  if (omittedLines > 0 || errors.length > 0) {
    parts.push('')
    parts.push('... [FUA omitted ' + omittedLines + ' lines] ...')
    if (errors.length > 0) {
      parts.push('')
      parts.push('[FUA error/warning lines from the omitted middle]')
      parts.push(...errors)
    }
    parts.push('')
    parts.push('... [FUA end of omitted middle] ...')
  }
  parts.push('')
  parts.push(...tail)

  let output = parts.join('\n')
  if (output.length > maxChars) output = output.slice(0, maxChars - 1) + '…'
  return {
    text: output,
    compacted: true,
    omittedLines,
    omittedChars,
  }
}

/* ------------------------------------------------------------------ */
/* persistent store                                                    */
/* ------------------------------------------------------------------ */

function createStore(config, baseDir) {
  const root = isAbsolute(config.memoryDir)
    ? resolve(config.memoryDir)
    : resolve(baseDir || process.cwd(), config.memoryDir)
  const memoryFile = join(root, 'memory.jsonl')
  const checkpointFile = join(root, 'checkpoint.json')
  const spillDir = join(root, 'spill')
  const autoDir = join(root, 'auto')
  const budgetDir = join(root, 'budget')

  function ensure(...parts) {
    const dir = join(root, ...parts)
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      /* a read-only workspace surfaces later as a tool error */
    }
    return dir
  }

  function readJson(file, fallback) {
    try {
      if (!existsSync(file)) return fallback
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      return fallback
    }
  }

  function writeJson(file, value) {
    ensure()
    const tmp = file + '.tmp-' + process.pid
    try {
      writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
      renameSync(tmp, file)
    } catch {
      try {
        writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8')
      } catch {
        /* ignore */
      }
    }
  }

  function readRows() {
    try {
      if (!existsSync(memoryFile)) return []
      const text = readFileSync(memoryFile, 'utf8')
      if (!text) return []
      const rows = []
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try {
          const row = JSON.parse(line)
          if (row && typeof row === 'object') rows.push(row)
        } catch {
          /* skip a torn line */
        }
      }
      return rows
    } catch {
      return []
    }
  }

  function compactMemory(rows) {
    try {
      if (rows.length > config.maxMemoryEntries) rows = rows.slice(-config.maxMemoryEntries)
      const body = rows.map(row => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : '')
      writeFileSync(memoryFile, body, 'utf8')
    } catch {
      /* ignore */
    }
    return rows
  }

  function appendRow(row) {
    ensure()
    try {
      appendFileSync(memoryFile, JSON.stringify(row) + '\n', 'utf8')
      if (existsSync(memoryFile) && statSync(memoryFile).size > config.maxMemoryBytes) {
        compactMemory(readRows())
      }
    } catch {
      /* ignore */
    }
  }

  function rewriteRows(rows) {
    ensure()
    compactMemory(rows)
  }

  function spill(fullText, meta) {
    ensure('spill')
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const tool = safeId(meta.tool).slice(0, 40)
    const call = safeId(meta.callId).slice(0, 40)
    const file = join(spillDir, stamp + '-' + tool + '-' + call + '.log')
    try {
      writeFileSync(file, fullText, 'utf8')
      if (config.maxSpillFiles > 0) {
        try {
          const logs = readdirSync(spillDir).filter(name => name.endsWith('.log')).sort()
          const excess = logs.length - config.maxSpillFiles
          for (let i = 0; i < excess; i++) {
            try { unlinkSync(join(spillDir, logs[i])) } catch { /* ignore */ }
          }
        } catch { /* pruning is best effort */ }
      }
      return file
    } catch {
      return ''
    }
  }

  function readCheckpoint() {
    return readJson(checkpointFile, null)
  }

  function writeCheckpoint(value) {
    writeJson(checkpointFile, value)
  }

  function autoFile(sessionId) {
    ensure('auto')
    return join(autoDir, safeId(sessionId) + '.json')
  }

  function readAuto(sessionId) {
    return readJson(autoFile(sessionId), null)
  }

  function writeAuto(sessionId, value) {
    writeJson(autoFile(sessionId), value)
  }

  function budgetFile(sessionId) {
    ensure('budget')
    return join(budgetDir, safeId(sessionId) + '.json')
  }

  function readBudget(sessionId) {
    return readJson(budgetFile(sessionId), null)
  }

  function writeBudget(sessionId, value) {
    writeJson(budgetFile(sessionId), value)
  }

  return {
    root,
    memoryFile,
    checkpointFile,
    spillDir,
    ensure,
    readRows,
    appendRow,
    rewriteRows,
    spill,
    readCheckpoint,
    writeCheckpoint,
    readAuto,
    writeAuto,
    readBudget,
    writeBudget,
  }
}

/* ------------------------------------------------------------------ */
/* plugin                                                              */
/* ------------------------------------------------------------------ */

/**
 * Install the FUA governor.
 * @param {any} ctx Cordis context.
 * @param {Partial<typeof DEFAULTS>} [input] plugin-row configuration.
 */
export function apply(ctx, input) {
  const config = { ...DEFAULTS, ...(input && typeof input === 'object' ? input : {}) }
  config.toolLimits = { ...DEFAULTS.toolLimits, ...(input?.toolLimits ?? {}) }
  config.excludeTools = Array.isArray(input?.excludeTools) ? input.excludeTools : DEFAULTS.excludeTools
  config.hardStopAllow = Array.isArray(input?.hardStopAllow) ? input.hardStopAllow : DEFAULTS.hardStopAllow
  config.budgetCny = Math.max(0.0001, num(config.budgetCny) || DEFAULTS.budgetCny)
  config.budgetWarnRatio = clamp(num(config.budgetWarnRatio) || DEFAULTS.budgetWarnRatio, 0, 1)
  config.maxToolResultChars = Math.max(400, Math.floor(num(config.maxToolResultChars) || DEFAULTS.maxToolResultChars))
  config.dedupeWindow = Math.max(0, Math.floor(num(config.dedupeWindow) || DEFAULTS.dedupeWindow))
  config.recallLimit = Math.max(1, Math.min(20, Math.floor(num(config.recallLimit) || DEFAULTS.recallLimit)))
  config.maxSpillFiles = Math.max(0, Math.floor(num(config.maxSpillFiles) || 0))

  let store = createStore(config, process.cwd())
  let storeBase = store.root
  const budgetBySession = new Map()
  const autoBySession = new Map()
  const seenBySession = new Map()
  const readPathsBySession = new Map()
  let checkpointCache = store.readCheckpoint()
  let savingsChars = 0
  let savingsCalls = 0
  let dedupeCalls = 0

  function checkpointPrompt() {
    const cp = checkpointCache
    if (!cp || typeof cp !== 'object') return ''
    const when = cp.updatedAt ? age(Date.parse(cp.updatedAt) || Date.now()) : 'unknown time'
    const pieces = []
    if (cp.summary) pieces.push('summary: ' + oneLine(cp.summary, 220))
    if (cp.next) pieces.push('next: ' + oneLine(cp.next, 180))
    if (Array.isArray(cp.open) && cp.open.length > 0) pieces.push('open: ' + cp.open.slice(0, 3).map(x => oneLine(x, 70)).join('; '))
    if (pieces.length === 0) return ''
    return ('FUA checkpoint (' + when + '): ' + pieces.join(' | ')).slice(0, config.checkpointPromptChars)
  }

  /**
   * Point memory at the session workspace. DSH's server process cwd is not
   * guaranteed to be the project root, so a relative memoryDir resolves from
   * the session header instead. Switching workspace drops per-session caches
   * so memory and cost never leak between projects.
   */
  function ensureStore(session) {
    const cwd = typeof session?.header?.cwd === 'string' && session.header.cwd.length > 0
      ? session.header.cwd
      : process.cwd()
    const next = createStore(config, cwd)
    if (next.root === storeBase) return store
    store = next
    storeBase = next.root
    checkpointCache = store.readCheckpoint()
    budgetBySession.clear()
    autoBySession.clear()
    seenBySession.clear()
    readPathsBySession.clear()
    return store
  }

  function budgetFor(sessionId) {
    const key = safeId(sessionId)
    let budget = budgetBySession.get(key)
    if (budget) return budget
    const saved = store.readBudget(key)
    budget = {
      input: num(saved?.input),
      cacheRead: num(saved?.cacheRead),
      cacheWrite: num(saved?.cacheWrite),
      output: num(saved?.output),
      cost: num(saved?.cost),
      calls: num(saved?.calls),
      messages: num(saved?.messages),
      updatedAt: typeof saved?.updatedAt === 'string' ? saved.updatedAt : '',
    }
    budgetBySession.set(key, budget)
    return budget
  }

  function costOf(usage, budget) {
    const input = num(usage?.inputTokens)
    const cacheRead = num(usage?.cacheReadTokens)
    const cacheWrite = num(usage?.cacheWriteTokens)
    const output = num(usage?.outputTokens)
    const cost = (
      input * config.inputCnyPerM
      + cacheRead * config.cachedInputCnyPerM
      + cacheWrite * config.cacheWriteCnyPerM
      + output * config.outputCnyPerM
    ) / 1_000_000
    budget.input += input
    budget.cacheRead += cacheRead
    budget.cacheWrite += cacheWrite
    budget.output += output
    budget.cost += cost
    budget.calls += 1
    budget.messages += 1
    budget.updatedAt = new Date().toISOString()
  }

  function budgetWarning(sessionId) {
    const budget = budgetFor(sessionId)
    if (!budget || budget.cost <= 0) return ''
    const ratio = budget.cost / config.budgetCny
    if (ratio < config.budgetWarnRatio) return ''
    const pct = (ratio * 100).toFixed(0)
    if (ratio >= 1) {
      return 'FUA budget exhausted: ' + cny(budget.cost) + ' of ' + cny(config.budgetCny)
        + ' (' + pct + '%). Stop expanding scope; checkpoint, summarize, and finish with targeted reads.'
    }
    return 'FUA budget: ' + cny(budget.cost) + ' of ' + cny(config.budgetCny)
      + ' (' + pct + '%). Prefer targeted reads, checkpoint at the next milestone, avoid dumping whole files.'
  }

  function autoFor(sessionId) {
    const key = safeId(sessionId)
    let auto = autoBySession.get(key)
    if (auto) return auto
    const saved = store.readAuto(key)
    auto = {
      todos: Array.isArray(saved?.todos) ? saved.todos.slice(-12) : [],
      files: Array.isArray(saved?.files) ? saved.files.slice(-12) : [],
      lastTurn: num(saved?.lastTurn),
      updatedAt: typeof saved?.updatedAt === 'string' ? saved.updatedAt : '',
    }
    autoBySession.set(key, auto)
    return auto
  }

  function saveAuto(sessionId, auto) {
    auto.updatedAt = new Date().toISOString()
    store.writeAuto(sessionId, auto)
  }

  function readPaths(sessionId) {
    const key = safeId(sessionId)
    let set = readPathsBySession.get(key)
    if (!set) {
      set = new Set()
      readPathsBySession.set(key, set)
    }
    return set
  }

  /** Extract file paths from common read/write tool arguments. */
  function pathsFromArgs(args) {
    const out = []
    if (!args || typeof args !== 'object') return out
    for (const field of ['file_path', 'path', 'filePath']) {
      if (typeof args[field] === 'string') out.push(args[field])
    }
    if (Array.isArray(args.files)) {
      for (const entry of args.files) {
        if (typeof entry === 'string') out.push(entry)
        else if (entry && typeof entry === 'object' && typeof entry.path === 'string') out.push(entry.path)
      }
    }
    return out.filter(Boolean)
  }

  function normalizePath(value, session) {
    try {
      const base = typeof session?.header?.cwd === 'string' && session.header.cwd.length > 0
        ? session.header.cwd
        : process.cwd()
      return resolve(base, value)
    } catch {
      return value
    }
  }

  /* ---------------- tool ---------------- */

  const parameters = {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: {
        type: 'string',
        enum: ACTIONS,
        description: 'status | remember | recall | checkpoint | verify | forget',
      },
      key: { type: 'string', description: 'Stable memory key (remember/forget).' },
      value: { type: 'string', description: 'Fact or decision text (remember).' },
      source: { type: 'string', description: 'Evidence: file:line, command output, URL, or user statement.' },
      confidence: { type: 'number', description: '0..1; omit to derive from whether a source was given.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Optional retrieval tags.' },
      query: { type: 'string', description: 'Recall query; omit for most recent entries.' },
      limit: { type: 'integer', description: 'Recall size (1..20).' },
      summary: { type: 'string', description: 'Checkpoint: what is now true.' },
      next: { type: 'string', description: 'Checkpoint: the exact next action.' },
      files: { type: 'array', items: { type: 'string' }, description: 'Checkpoint: files that matter.' },
      open: { type: 'array', items: { type: 'string' }, description: 'Checkpoint: unresolved questions or TODOs.' },
      claim: { type: 'string', description: 'Verify: the completion/quality claim.' },
      method: { type: 'string', description: 'Verify: how it was checked (test, command, diff, review).' },
      result: { type: 'string', enum: ['pass', 'fail', 'partial'], description: 'Verify: observed outcome.' },
      evidence: { type: 'string', description: 'Verify: exact output, path, or artifact proving the result.' },
    },
    required: ['action'],
  }

  const output = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    render(_args, value) {
      return [{ type: 'text', text: String(value?.text ?? '') }]
    },
  }

  async function execute(args, exec) {
    const action = String(args?.action ?? '')
    if (!ACTIONS.includes(action)) {
      throw new Error('fua: action must be one of ' + ACTIONS.join(', '))
    }
    ensureStore(exec?.agent?.session)
    const sessionId = sessionIdOf(exec?.agent?.session)

    if (action === 'status') {
      return { text: statusText(sessionId) }
    }

    if (action === 'remember') {
      const value = str(args.value, 4000).trim()
      if (!value) throw new Error('fua remember: value is required')
      const key = oneLine(args.key, 120) || oneLine(value, 80).replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '') || 'note-' + Date.now()
      const source = oneLine(args.source, 500)
      const confidence = clamp(
        typeof args.confidence === 'number' && Number.isFinite(args.confidence)
          ? args.confidence
          : source ? 0.85 : 0.55,
        0,
        1,
      )
      const tags = uniqueStrings(args.tags, 8, 40)
      store.appendRow({
        ts: Date.now(),
        kind: 'fact',
        key,
        value,
        source,
        confidence,
        tags,
        session: sessionId,
      })
      return {
        text: 'FUA remembered "' + key + '" (confidence ' + confidence.toFixed(2)
          + (source ? ', source: ' + source : ', no source — treat as unverified') + ').',
      }
    }

    if (action === 'recall') {
      const query = str(args.query, 500).trim()
      const limit = clamp(Math.floor(num(args.limit) || config.recallLimit), 1, 20)
      const rows = store.readRows()
      if (rows.length === 0) return { text: 'FUA memory is empty for this project. Record durable facts with action="remember".' }

      const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
      const latestByKey = new Map()
      for (const row of rows) {
        const key = String(row.key ?? '')
        const prior = latestByKey.get(key)
        if (!prior || num(row.ts) >= num(prior.ts)) latestByKey.set(key, row)
      }
      const candidates = [...latestByKey.values()].map(row => {
        const hay = (String(row.key ?? '') + ' ' + String(row.value ?? '') + ' ' + (Array.isArray(row.tags) ? row.tags.join(' ') : '')).toLowerCase()
        let matches = 0
        for (const term of terms) if (hay.includes(term)) matches += 1
        let score = matches * 10
        if (row.kind === 'verification') score += row.result === 'pass' ? 4 : 1
        if (row.kind === 'checkpoint') score += 2
        // Recency is a tie-breaker only: it must not turn a non-match into a hit.
        score += Math.min(3, Math.max(0, 3 - (Date.now() - num(row.ts)) / 86_400_000)) / 100
        return { row, score, matches }
      })
      if (query) candidates.sort((a, b) => b.score - a.score || num(b.row.ts) - num(a.row.ts))
      else candidates.sort((a, b) => num(b.row.ts) - num(a.row.ts))
      const picked = (query ? candidates.filter(x => x.matches > 0) : candidates).slice(0, limit)
      if (picked.length === 0) return { text: 'FUA recall: no memory matches "' + query + '".' }

      const lines = ['FUA memory (' + picked.length + ' of ' + candidates.length + ' keys):']
      for (const { row } of picked) {
        const tag = row.kind === 'verification'
          ? 'verify:' + String(row.result ?? '?')
          : row.kind === 'checkpoint' ? 'checkpoint' : 'fact'
        const conf = typeof row.confidence === 'number' ? ' conf=' + row.confidence.toFixed(2) : ''
        const src = row.source ? ' src=' + oneLine(row.source, 120) : ''
        lines.push('- [' + tag + '] ' + String(row.key ?? '') + ': ' + oneLine(row.value, 500) + conf + src + ' (' + age(num(row.ts)) + ')')
      }
      return { text: lines.join('\n') }
    }

    if (action === 'verify') {
      const claim = str(args.claim, 1000).trim()
      const method = str(args.method, 800).trim()
      const result = String(args.result ?? '')
      const evidence = str(args.evidence, 2000).trim()
      if (!claim) throw new Error('fua verify: claim is required')
      if (!method) throw new Error('fua verify: method is required')
      if (!['pass', 'fail', 'partial'].includes(result)) throw new Error('fua verify: result must be pass, fail, or partial')
      if (result === 'pass' && !evidence) throw new Error('fua verify: a pass claim requires evidence (command output, file:line, test result)')
      const key = 'verify:' + oneLine(claim, 90).replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '')
      store.appendRow({
        ts: Date.now(),
        kind: 'verification',
        key,
        claim,
        value: claim,
        method,
        result,
        evidence,
        confidence: result === 'pass' ? 1 : result === 'partial' ? 0.6 : 0.2,
        source: evidence || method,
        session: sessionId,
      })
      return {
        text: 'FUA verified [' + result + '] ' + oneLine(claim, 180)
          + ' — method: ' + oneLine(method, 180) + (evidence ? ' — evidence: ' + oneLine(evidence, 240) : ''),
      }
    }

    if (action === 'forget') {
      const key = oneLine(args.key, 120)
      if (!key) throw new Error('fua forget: key is required')
      const rows = store.readRows()
      const kept = rows.filter(row => String(row.key ?? '') !== key)
      const removed = rows.length - kept.length
      store.rewriteRows(kept)
      return { text: removed > 0 ? 'FUA forgot "' + key + '" (' + removed + ' entries).' : 'FUA forget: no entry with key "' + key + '".' }
    }

    if (action === 'checkpoint') {
      const summary = str(args.summary, 2000).trim()
      const next = str(args.next, 1000).trim()
      const files = uniqueStrings(args.files, 20, 300)
      const open = uniqueStrings(args.open, 20, 300)
      const auto = autoFor(sessionId)

      if (!summary && !next && files.length === 0 && open.length === 0) {
        const current = store.readCheckpoint()
        if (!current) return { text: 'FUA checkpoint: none yet. Call action="checkpoint" with summary and next.' }
        return { text: checkpointText(current) }
      }

      const previous = store.readCheckpoint()
      const mergedFiles = [...new Set([...files, ...(previous?.files ?? []), ...(auto.files ?? [])])].slice(0, 20)
      // Omitting "open" keeps the previous unresolved list; sending [] clears it.
      const mergedOpen = Array.isArray(args.open) ? open : (Array.isArray(previous?.open) ? previous.open : [])
      const checkpoint = {
        version: 1,
        updatedAt: new Date().toISOString(),
        session: sessionId,
        summary: summary || oneLine(previous?.summary ?? '', 2000),
        next: next || oneLine(previous?.next ?? '', 1000),
        files: mergedFiles,
        open: mergedOpen,
        todos: Array.isArray(auto.todos) ? auto.todos.slice(-12) : [],
      }
      store.writeCheckpoint(checkpoint)
      checkpointCache = checkpoint
      store.appendRow({
        ts: Date.now(),
        kind: 'checkpoint',
        key: 'checkpoint:' + checkpoint.updatedAt,
        value: oneLine(checkpoint.summary, 800),
        source: store.checkpointFile,
        confidence: 0.9,
        tags: ['checkpoint'],
        session: sessionId,
        next: checkpoint.next,
      })
      return {
        text: 'FUA checkpoint saved: ' + store.checkpointFile
          + '\nsummary: ' + (checkpoint.summary || '(unchanged)')
          + (checkpoint.next ? '\nnext: ' + checkpoint.next : '')
          + (checkpoint.files.length ? '\nfiles: ' + checkpoint.files.slice(0, 8).join(', ') : '')
          + (checkpoint.open.length ? '\nopen: ' + checkpoint.open.slice(0, 6).join('; ') : ''),
      }
    }

    return { text: 'FUA: unsupported action.' }
  }

  function checkpointText(cp) {
    const when = cp.updatedAt ? age(Date.parse(cp.updatedAt) || Date.now()) : 'unknown time'
    const lines = ['FUA checkpoint (' + when + '): ' + (cp.summary ? oneLine(cp.summary, 500) : '(no summary)')]
    if (cp.next) lines.push('next: ' + oneLine(cp.next, 300))
    if (Array.isArray(cp.open) && cp.open.length) lines.push('open: ' + cp.open.slice(0, 6).map(x => oneLine(x, 120)).join('; '))
    if (Array.isArray(cp.files) && cp.files.length) lines.push('files: ' + cp.files.slice(0, 8).join(', '))
    return lines.join('\n')
  }

  function statusText(sessionId) {
    const budget = budgetFor(sessionId)
    const auto = autoFor(sessionId)
    const rows = store.readRows()
    const verified = rows.filter(row => row.kind === 'verification' && row.result === 'pass').length
    const failed = rows.filter(row => row.kind === 'verification' && row.result === 'fail').length
    const ratio = budget.cost / config.budgetCny
    const cp = store.readCheckpoint()
    const lines = [
      'FUA status',
      '- budget: ' + cny(budget.cost) + ' / ' + cny(config.budgetCny) + ' (' + (ratio * 100).toFixed(1) + '%), '
        + budget.calls + ' model calls, ' + Math.round(budget.input + budget.cacheRead + budget.cacheWrite) + ' in / ' + Math.round(budget.output) + ' out',
      '- savings: ' + savingsChars.toLocaleString('en-US') + ' chars (~' + Math.ceil(savingsChars / 4).toLocaleString('en-US')
        + ' tokens) across ' + savingsCalls + ' compacted/deduped results' + (dedupeCalls ? ', ' + dedupeCalls + ' deduped' : ''),
      '- memory: ' + rows.length + ' rows, ' + verified + ' verified pass, ' + failed + ' failed',
      '- auto: ' + (auto.files?.length ?? 0) + ' files touched, '
        + (auto.todos?.filter(todo => todo?.status !== 'completed').length ?? 0) + ' open todos',
      '- checkpoint: ' + (cp ? oneLine(cp.summary, 180) + ' (' + age(Date.parse(cp.updatedAt) || Date.now()) + ')' : 'none'),
      '- store: ' + store.root,
    ]
    if (ratio >= config.budgetWarnRatio) lines.push('- ' + budgetWarning(sessionId))
    return lines.join('\n')
  }

  try {
    ctx.tools.register({
      name: TOOL_NAME,
      description: TOOL_DESCRIPTION,
      parameters,
      output,
      isConcurrencySafe(args) {
        const action = String(args?.action ?? '')
        return action === 'status' || action === 'recall'
      },
      execute,
    })
  } catch (error) {
    // A duplicate row or an older runtime must not take the session down.
    console.error('[fua] tool registration failed:', error instanceof Error ? error.message : error)
  }

  /* ---------------- system prompt ---------------- */

  const promptOrder = (lookup, fallback) => {
    try {
      const order = lookup()
      return typeof order === 'number' && Number.isFinite(order) ? order : fallback
    } catch {
      return fallback
    }
  }

  try {
    if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
      ctx.systemPrompt.section({
        name: SECTION_NAME,
        order: promptOrder(
          () => ctx.systemPrompt.getSectionOrder?.(SECTION_NAME),
          900,
        ),
        interpolate: false,
        text: SECTION_TEXT,
      })
    }
    if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
      ctx.systemPrompt.context({
        name: CHECKPOINT_CONTEXT,
        order: promptOrder(
          () => ctx.systemPrompt.getContextOrder?.(CHECKPOINT_CONTEXT),
          910,
        ),
        interpolate: false,
        text: () => checkpointPrompt(),
      })
      ctx.systemPrompt.context({
        name: BUDGET_CONTEXT,
        order: promptOrder(
          () => ctx.systemPrompt.getContextOrder?.(BUDGET_CONTEXT),
          911,
        ),
        interpolate: false,
        text: context => {
          try {
            ensureStore(context?.agent?.session)
            const sessionId = sessionIdOf(context?.agent?.session)
            return budgetWarning(sessionId)
          } catch {
            return ''
          }
        },
      })
    }
  } catch (error) {
    console.error('[fua] prompt registration failed:', error instanceof Error ? error.message : error)
  }

  /* ---------------- session observation ---------------- */

  try {
    ctx.on('session/event', (session, event) => {
      try {
        if (!event || typeof event !== 'object') return
        ensureStore(session)
        const sessionId = sessionIdOf(session)
        if (event.type === 'assistant/message' && event.data?.usage) {
          const budget = budgetFor(sessionId)
          costOf(event.data.usage, budget)
          if (budget.messages % 5 === 0) store.writeBudget(sessionId, budget)
        }
        if (event.type === 'todo/write' && Array.isArray(event.data?.todos)) {
          const auto = autoFor(sessionId)
          auto.todos = event.data.todos.slice(-12).map(todo => ({
            content: oneLine(todo?.content, 200),
            status: String(todo?.status ?? 'pending'),
          }))
          saveAuto(sessionId, auto)
        }
        if (event.type === 'turn/end') {
          const auto = autoFor(sessionId)
          auto.lastTurn = Math.max(auto.lastTurn, num(event.data?.turn))
          saveAuto(sessionId, auto)
          store.writeBudget(sessionId, budgetFor(sessionId))
        }
      } catch {
        /* observation must never break the session */
      }
    })
  } catch (error) {
    console.error('[fua] session hook failed:', error instanceof Error ? error.message : error)
  }

  /* ---------------- pre-execute policy ---------------- */

  try {
    ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        ensureStore(exec.agent?.session)
        if (config.hardStop && exec.name !== TOOL_NAME && !config.hardStopAllow.includes(exec.name)) {
          const budget = budgetFor(sessionIdOf(exec.agent?.session))
          if (budget.cost >= config.budgetCny) {
            return {
              kind: 'deny',
              reason: 'FUA budget exhausted (' + cny(budget.cost) + ' of ' + cny(config.budgetCny)
                + '). Finish with targeted reads, checkpoint the state, and ask for a higher budget.',
            }
          }
        }
        if (config.requireReadBeforeEdit && (exec.name === 'edit' || exec.name === 'write')) {
          const target = pathsFromArgs(exec.arguments)[0]
          if (target) {
            const absolute = normalizePath(target, exec.agent?.session)
            const set = readPaths(sessionIdOf(exec.agent?.session))
            if (existsSync(absolute) && !set.has(absolute)) {
              return {
                kind: 'deny',
                reason: 'FUA: read ' + target + ' in this session before editing it. Blind edits are the main hallucination risk.',
              }
            }
          }
        }
      } catch {
        /* fall through to the other policies */
      }
      return next()
    })
  } catch (error) {
    console.error('[fua] pre-execute hook failed:', error instanceof Error ? error.message : error)
  }

  /* ---------------- post-execute compaction ---------------- */

  try {
    ctx.on('tools/post-execute', async (exec, result, next) => {
      let downstream
      try {
        downstream = await next()
      } catch (error) {
        throw error
      }

      try {
        ensureStore(exec.agent?.session)
        const sessionId = sessionIdOf(exec.agent?.session)

        // Read tracking is independent of output compaction.
        if (['read', 'ops_read_files', 'ops_inspect_local_file', 'read_files'].includes(exec.name) && !result?.isError) {
          const set = readPaths(sessionId)
          for (const target of pathsFromArgs(exec.arguments)) set.add(normalizePath(target, exec.agent?.session))
        }
        if (['write', 'edit'].includes(exec.name) && !result?.isError) {
          const auto = autoFor(sessionId)
          for (const target of pathsFromArgs(exec.arguments)) {
            if (!auto.files.includes(target)) auto.files.push(target)
          }
          auto.files = auto.files.slice(-12)
          saveAuto(sessionId, auto)
        }

        if (!downstream || downstream.kind === 'block') return downstream
        if (config.excludeTools.includes(exec.name)) return downstream

        const content = Array.isArray(downstream.content) ? downstream.content : result?.content
        if (!Array.isArray(content) || content.length === 0) return downstream
        const textBlocks = content.filter(block => block && block.type === 'text' && typeof block.text === 'string')
        if (textBlocks.length === 0) return downstream

        const fullText = textBlocks.map(block => block.text).join('\n\n')
        if (fullText.length < 300) return downstream

        const limit = config.toolLimits[exec.name] ?? config.maxToolResultChars
        if (!limit || limit <= 0) return downstream

        // Identical-output dedupe: only for successful, non-trivial results.
        const seen = seenBySession.get(sessionId) ?? []
        seenBySession.set(sessionId, seen)
        const hash = hashText(fullText)
        const prior = config.dedupeWindow > 0 && !result?.isError
          ? seen.slice(-config.dedupeWindow).find(entry => entry.hash === hash)
          : undefined

        if (prior) {
          dedupeCalls += 1
          savingsCalls += 1
          const saved = Math.max(0, fullText.length - 160)
          savingsChars += saved
          const replacement = '[FUA dedupe] This output is byte-identical to a recent result in this session (sha ' + hash.slice(0, 8) + ').'
            + (prior.spill ? '\nFull text: ' + prior.spill : '')
            + '\nIf the underlying state may have changed, re-run narrowly or read the cited file.'
          const newContent = [{ type: 'text', text: replacement }, ...content.filter(block => block.type !== 'text')]
          return { ...downstream, content: newContent }
        }

        if (fullText.length <= limit) {
          seen.push({ hash, spill: '', at: Date.now() })
          if (seen.length > Math.max(24, config.dedupeWindow * 2)) seen.splice(0, seen.length - 24)
          return downstream
        }

        // Reserve room for the FUA header so the final text block honors the limit.
        const compacted = compactText(fullText, Math.max(400, limit - 180))
        if (!compacted.compacted || compacted.text.length >= fullText.length) return downstream

        const spillPath = store.spill(fullText, { tool: exec.name, callId: exec.callId })
        // Losing the full text would make the summary unverifiable: keep the
        // original result instead of compacting when the spill cannot be written.
        if (!spillPath) return downstream
        const header = '[FUA compacted ' + fullText.length.toLocaleString('en-US') + ' chars / '
          + fullText.split('\n').length.toLocaleString('en-US') + ' lines → '
          + compacted.text.length.toLocaleString('en-US') + ' chars]'
          + '\n[full output: ' + (spillPath || '(spill write failed)') + ']'
        const replacement = header + '\n' + compacted.text
        const newContent = [{ type: 'text', text: replacement }, ...content.filter(block => block.type !== 'text')]

        savingsChars += Math.max(0, fullText.length - replacement.length)
        savingsCalls += 1
        seen.push({ hash, spill: spillPath, at: Date.now() })
        if (seen.length > Math.max(24, config.dedupeWindow * 2)) seen.splice(0, seen.length - 24)

        return { ...downstream, content: newContent }
      } catch {
        return downstream
      }
    })
  } catch (error) {
    console.error('[fua] post-execute hook failed:', error instanceof Error ? error.message : error)
  }
}

export default { name, inject, apply }
