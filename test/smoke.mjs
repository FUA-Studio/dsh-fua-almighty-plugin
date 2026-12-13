import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = process.cwd()
const dirA = join(root, '.tmp-test-a')
const dirB = join(root, '.tmp-test-b')
rmSync(dirA, { recursive: true, force: true })
rmSync(dirB, { recursive: true, force: true })

const { apply } = await import('../index.js')

function makeCtx() {
  const defs = []
  const sections = []
  const contexts = []
  const hooks = new Map()
  return {
    defs,
    sections,
    contexts,
    hooks,
    ctx: {
      tools: { register(def) { defs.push(def) } },
      systemPrompt: {
        section(s) { sections.push(s) },
        context(c) { contexts.push(c) },
      },
      on(event, handler) { hooks.set(event, handler) },
    },
  }
}

const A = makeCtx()
apply(A.ctx, { memoryDir: '.tmp-test-a', maxToolResultChars: 1000, toolLimits: { run_code: 900 }, dedupeWindow: 4 })
assert.equal(A.defs.length, 1, 'one tool registered')
const tool = A.defs[0]
assert.equal(tool.name, 'fua')
assert.equal(typeof tool.execute, 'function')
assert.ok(A.sections.find(s => s.name === 'FUA_GOVERNOR'), 'governor section')
assert.ok(A.contexts.find(c => c.name === 'FUA_CHECKPOINT'), 'checkpoint context')
assert.ok(A.contexts.find(c => c.name === 'FUA_BUDGET'), 'budget context')
assert.ok(A.hooks.has('session/event'), 'session hook')
assert.ok(A.hooks.has('tools/pre-execute'), 'pre-execute hook')
assert.ok(A.hooks.has('tools/post-execute'), 'post-execute hook')

const exec = (callId, name, args) => ({ callId, name, arguments: args ?? {}, agent: { session: { id: 's1' } } })

// status on empty store
let out = await tool.execute({ action: 'status' }, exec('c0', 'fua'))
assert.match(out.text, /FUA status/)
assert.match(out.text, /budget: ¥0\.0000 \/ ¥5\.0000/)

// remember requires a value
await assert.rejects(() => tool.execute({ action: 'remember' }, exec('c1', 'fua')), /value is required/)

const remembered = await tool.execute({
  action: 'remember', key: 'stack', value: 'Full-stack app uses Vite + Hono + SQLite', source: 'package.json:12', tags: ['arch'],
}, exec('c1b', 'fua'))
assert.match(remembered.text, /confidence 0\.85/)

// source-less facts are marked unverified
const weak = await tool.execute({ action: 'remember', key: 'guess', value: 'maybe uses Redis' }, exec('c1c', 'fua'))
assert.match(weak.text, /confidence 0\.55/)
assert.match(weak.text, /unverified/)

// recall finds by keyword and marks provenance
const recalled = await tool.execute({ action: 'recall', query: 'vite' }, exec('c2', 'fua'))
assert.match(recalled.text, /stack: Full-stack app/)
assert.match(recalled.text, /src=package\.json:12/)
assert.match(recalled.text, /conf=0\.85/)
const noHit = await tool.execute({ action: 'recall', query: 'kubernetes' }, exec('c3', 'fua'))
assert.match(noHit.text, /no memory matches/)

// verify: pass without evidence is rejected, pass with evidence recorded
await assert.rejects(() => tool.execute({ action: 'verify', claim: 'build passes', method: 'npm run build', result: 'pass' }, exec('c4', 'fua')), /requires evidence/)
const verified = await tool.execute({
  action: 'verify', claim: 'build passes', method: 'npm run build', result: 'pass', evidence: 'exit 0, dist/index.js 12KB',
}, exec('c5', 'fua'))
assert.match(verified.text, /\[pass\]/)
const afterVerify = await tool.execute({ action: 'status' }, exec('c6', 'fua'))
assert.match(afterVerify.text, /1 verified pass/)

// checkpoint round trip
const cp = await tool.execute({
  action: 'checkpoint', summary: 'API scaffolded', next: 'wire auth', files: ['src/api.ts'], open: ['no tests yet'],
}, exec('c7', 'fua'))
assert.match(cp.text, /checkpoint saved/)
assert.match(cp.text, /next: wire auth/)
assert.match(A.contexts.find(c => c.name === 'FUA_CHECKPOINT').text({}), /API scaffolded/)
assert.match(A.contexts.find(c => c.name === 'FUA_CHECKPOINT').text({}), /no tests yet/)

// checkpoint without "open" keeps unresolved items; explicit [] clears them
const cp2 = await tool.execute({ action: 'checkpoint', summary: 'API scaffolded v2' }, exec('c7b', 'fua'))
assert.match(cp2.text, /API scaffolded v2/)
assert.match(cp2.text, /no tests yet/)
const cp3 = await tool.execute({ action: 'checkpoint', summary: 'API scaffolded v3', open: [] }, exec('c7c', 'fua'))
assert.doesNotMatch(cp3.text, /no tests yet/)

// forget
const forgotten = await tool.execute({ action: 'forget', key: 'guess' }, exec('c8', 'fua'))
assert.match(forgotten.text, /forgot "guess"/)
assert.match((await tool.execute({ action: 'recall', query: 'redis' }, exec('c9', 'fua'))).text, /no memory matches/)

// post-execute compaction + spill + dedupe
const lines = []
for (let i = 0; i < 500; i++) lines.push('line ' + i + ' ' + 'x'.repeat(40))
lines[250] = 'ERROR: build failed at src/main.ts:99'
const big = lines.join('\n')
const post = A.hooks.get('tools/post-execute')
const next = async () => ({ kind: 'accept', content: [{ type: 'text', text: big }] })
const compactedDecision = await post(exec('c10', 'run_code'), { isError: false, content: [{ type: 'text', text: big }] }, next)
const compactedText = compactedDecision.content[0].text
assert.match(compactedText, /^\[FUA compacted /)
assert.ok(compactedText.length <= 1000, 'compacted under limit, got ' + compactedText.length)
assert.match(compactedText, /ERROR: build failed at src\/main\.ts:99/)
assert.match(compactedText, /full output: /)
const spillPath = compactedText.match(/full output: ([^\]\n]+)/)[1]
assert.ok(existsSync(spillPath), 'spill file exists')
assert.equal(readFileSync(spillPath, 'utf8'), big, 'spill preserves full text')

const deduped = await post(exec('c11', 'run_code'), { isError: false, content: [{ type: 'text', text: big }] }, next)
assert.match(deduped.content[0].text, /^\[FUA dedupe\]/)
assert.match(deduped.content[0].text, /byte-identical/)

// short output untouched
const small = await post(exec('c12', 'run_code'), { isError: false, content: [{ type: 'text', text: 'ok' }] }, async () => ({ kind: 'accept', content: [{ type: 'text', text: 'ok' }] }))
assert.equal(small.content[0].text, 'ok')

// non-text blocks survive compaction
const mixed = await post(exec('c13', 'run_code'), { isError: false, content: [{ type: 'text', text: big }, { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } }] }, async () => ({ kind: 'accept', content: [{ type: 'text', text: big }, { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } }] }))
assert.equal(mixed.content.length, 2)
assert.equal(mixed.content[1].type, 'image')

// a downstream block from another plugin passes through untouched
const blocked = await post(exec('c13b', 'run_code'), { isError: false, content: [{ type: 'text', text: big }] }, async () => ({ kind: 'block', feedback: 'other plugin says no' }))
assert.equal(blocked.kind, 'block')
assert.equal(blocked.feedback, 'other plugin says no')

// fua's own tool output is exempt
const exempt = await post(exec('c14', 'fua'), { isError: false, content: [{ type: 'text', text: big }] }, next)
assert.equal(exempt.content[0].text, big)

// budget tracking: 3M uncached input tokens at ¥2/M + 100k output at ¥3/M
const sessionHook = A.hooks.get('session/event')
sessionHook({ id: 's1' }, { type: 'assistant/message', data: { usage: { inputTokens: 3_000_000, outputTokens: 100_000 } } })
const budgetText = A.contexts.find(c => c.name === 'FUA_BUDGET').text({ agent: { session: { id: 's1' } } })
assert.match(budgetText, /FUA budget exhausted/)
const statusAfter = await tool.execute({ action: 'status' }, exec('c15', 'fua'))
assert.match(statusAfter.text, /\/ ¥5\.0000/)
assert.match(statusAfter.text, /\(126\.0%\)/)

// hard stop denials
const B = makeCtx()
const editTarget = join(dirB, 'existing.txt')
mkdirSync(dirB, { recursive: true })
writeFileSync(editTarget, 'old')
apply(B.ctx, { memoryDir: '.tmp-test-b', hardStop: true, requireReadBeforeEdit: true, budgetCny: 0.01 })
const pre = B.hooks.get('tools/pre-execute')
const allow = async () => ({ kind: 'allow' })
const deniedEdit = await pre(exec('d1', 'edit', { file_path: editTarget }), allow)
assert.equal(deniedEdit.kind, 'deny')
assert.match(deniedEdit.reason, /read .* before editing/)
// reading the file clears the guard
await B.hooks.get('tools/post-execute')(exec('d2', 'read', { file_path: editTarget }), { isError: false, content: [{ type: 'text', text: 'old' }] }, allow)
assert.equal((await pre(exec('d3', 'edit', { file_path: editTarget }), allow)).kind, 'allow')
// spend the whole budget, then a mutating tool is denied
B.hooks.get('session/event')({ id: 's1' }, { type: 'assistant/message', data: { usage: { inputTokens: 1_000_000 } } })
const deniedBash = await pre(exec('d4', 'ops_bash', { command: 'ls' }), allow)
assert.equal(deniedBash.kind, 'deny')
assert.match(deniedBash.reason, /budget exhausted/)
assert.equal((await pre(exec('d5', 'read', { file_path: editTarget }), allow)).kind, 'allow', 'reads stay allowed after hard stop')

// downstream metadata survives compaction (coexistence with other plugins)
const withMeta = await post(exec('c17', 'run_code'), { isError: false, content: [{ type: 'text', text: big }] }, async () => ({
  kind: 'accept',
  content: [{ type: 'text', text: big }],
  additionalContexts: [{ source: 'other-plugin', content: [{ type: 'text', text: 'context from another plugin' }] }],
}))
assert.equal(withMeta.additionalContexts[0].source, 'other-plugin')

// unknown prompt-section names fall back to a fixed order instead of failing registration
const C = makeCtx()
C.ctx.systemPrompt.getSectionOrder = () => { throw new Error('unknown section') }
C.ctx.systemPrompt.getContextOrder = () => { throw new Error('unknown context') }
apply(C.ctx, { memoryDir: '.tmp-test-c' })
assert.equal(C.sections[0].order, 900)
assert.equal(C.contexts[0].order, 910)
rmSync(join(root, '.tmp-test-c'), { recursive: true, force: true })

// malformed action
await assert.rejects(() => tool.execute({ action: 'nope' }, exec('c16', 'fua')), /action must be one of/)

// relative memoryDir resolves from the session workspace, not the DSH server cwd
const D = makeCtx()
const ws = join(dirB, 'ws-project')
mkdirSync(ws, { recursive: true })
rmSync(join(root, '.fua-ws'), { recursive: true, force: true })
apply(D.ctx, { memoryDir: '.fua-ws' })
const dtool = D.defs[0]
const wsSession = { id: 'ws1', header: { cwd: ws } }
const wsExec = (callId) => ({ callId, name: 'fua', arguments: {}, agent: { session: wsSession } })
const wsRemember = await dtool.execute({ action: 'remember', key: 'root', value: 'workspace store', source: 'test' }, wsExec('w1'))
assert.match(wsRemember.text, /remembered/)
assert.ok(existsSync(join(ws, '.fua-ws', 'memory.jsonl')), 'store created under session workspace')
assert.ok(!existsSync(join(root, '.fua-ws', 'memory.jsonl')), 'store must not land in the server cwd')
const wsStatus = await dtool.execute({ action: 'status' }, wsExec('w2'))
assert.match(wsStatus.text, /\.fua-ws/)
assert.match(wsStatus.text, /1 rows/)

// spill retention: maxSpillFiles bounds disk usage
const S = makeCtx()
const spillRoot = join(root, '.tmp-spill')
rmSync(spillRoot, { recursive: true, force: true })
apply(S.ctx, { memoryDir: '.tmp-spill', maxToolResultChars: 300, maxSpillFiles: 2 })
const spost = S.hooks.get('tools/post-execute')
for (let i = 0; i < 4; i++) {
  const body = big + '\nrun=' + i
  await spost(exec('sp' + i, 'run_code'), { isError: false, content: [{ type: 'text', text: body }] }, async () => ({ kind: 'accept', content: [{ type: 'text', text: body }] }))
}
const spillLogs = readdirSync(join(spillRoot, 'spill')).filter(name => name.endsWith('.log'))
assert.equal(spillLogs.length, 2, 'old spill files pruned to maxSpillFiles')
rmSync(spillRoot, { recursive: true, force: true })

rmSync(dirA, { recursive: true, force: true })
rmSync(dirB, { recursive: true, force: true })
console.log('fua smoke: all assertions passed')
