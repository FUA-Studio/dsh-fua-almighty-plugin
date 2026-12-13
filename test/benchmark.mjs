import { rmSync } from 'node:fs'
import { join } from 'node:path'

const dir = join(process.cwd(), '.tmp-bench')
rmSync(dir, { recursive: true, force: true })
const { apply } = await import('../index.js')

const defs = []
const hooks = new Map()
const ctx = {
  tools: { register: def => defs.push(def) },
  systemPrompt: { section() {}, context() {} },
  on: (event, handler) => hooks.set(event, handler),
}
apply(ctx, {
  memoryDir: '.tmp-bench',
  maxToolResultChars: 4000,
  toolLimits: { ops_bash: 4500, run_code: 6000, read: 8000 },
  dedupeWindow: 12,
})
const post = hooks.get('tools/post-execute')
const next = text => async () => ({ kind: 'accept', content: [{ type: 'text', text }] })

const CJK = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g
const tokens = text => {
  const cjk = (text.match(CJK) || []).length
  return Math.ceil(cjk + (text.length - cjk) / 4)
}

function buildLog(lines, size) {
  const out = []
  let n = 0
  for (let i = 0; i < lines; i++) {
    let line = '  [build] chunk ' + i + ' transformed in ' + (3 + (i % 17)) + 'ms ' + 'x'.repeat(size)
    if (i === Math.floor(lines / 2)) line = 'ERROR: cannot resolve ./src/features/cart/CartTotal.tsx from src/App.tsx'
    out.push(line)
    n += line.length
  }
  return out.join('\n')
}

const calls = [
  { name: 'ops_bash', text: buildLog(900, 60) },          // ~60KB build log
  { name: 'read', text: buildLog(400, 50) },               // ~25KB source-ish
  { name: 'run_code', text: buildLog(700, 80) },           // ~60KB test log
  { name: 'ops_bash', text: buildLog(900, 60) },           // identical build log → dedupe
  { name: 'web_fetch', text: buildLog(350, 40) },          // ~17KB page
  { name: 'ops_bash', text: buildLog(500, 70) },           // ~38KB install log
  { name: 'read', text: buildLog(300, 45) },               // ~16KB
  { name: 'run_code', text: buildLog(600, 90) },           // ~57KB
]

let before = 0
let after = 0
let spill = 0
for (const [index, call] of calls.entries()) {
  const decision = await post(
    { callId: 'bench-' + index, name: call.name, arguments: {}, agent: { session: { id: 'bench' } } },
    { isError: false, content: [{ type: 'text', text: call.text }] },
    next(call.text),
  )
  const text = decision.content[0].text
  const original = tokens(call.text)
  const kept = tokens(text)
  before += original
  after += kept
  if (text.includes('full output:')) spill += 1
  console.log(
    String(index + 1).padStart(2) + ' ' + call.name.padEnd(10)
    + String(call.text.length).padStart(8) + ' chars → '
    + String(text.length).padStart(5) + ' chars  '
    + (original + ' → ' + kept + ' tokens').padEnd(20)
    + (kept < original ? Math.round((1 - kept / original) * 100) + '% saved' : 'untouched'),
  )
}
console.log('')
console.log('total: ' + before.toLocaleString('en-US') + ' → ' + after.toLocaleString('en-US') + ' estimated tokens')
console.log('saved: ' + (before - after).toLocaleString('en-US') + ' tokens (' + Math.round((1 - after / before) * 100) + '%), ' + spill + ' spill files')
rmSync(dir, { recursive: true, force: true })
