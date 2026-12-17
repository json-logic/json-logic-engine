// Benchmarks the speed of compiled rules (the generated code), per rule, in nanoseconds per call.
//
//   node bench/compiled.bench.js                    # this checkout
//   node bench/compiled.bench.js . /path/to/other   # compare checkouts, each in its own process, alternating
//   node bench/compiled.bench.js --show             # print the generated code for every rule
//
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { spawnSync } from 'child_process'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const args = process.argv.slice(2)
const ENGINE_DIR = path.resolve(process.env.ENGINE_DIR || root)

// Several objects with the same shape, so that the generated code is not specialized on one object.
const people = [
  { age: 34, country: 'US', name: 'Ada', score: 71, tags: ['a', 'b', 'c'], active: true, address: { city: 'Austin', zip: '73301' }, items: [{ price: 5, qty: 2 }, { price: 7, qty: 1 }, { price: 1.5, qty: 10 }], x: 7 },
  { age: 17, country: 'CA', name: 'Grace', score: 90, tags: ['d'], active: false, address: { city: 'Toronto', zip: 'M5V' }, items: [{ price: 3, qty: 1 }], x: 12 },
  { age: 62, country: 'US', name: 'Linus', score: 55, tags: ['a', 'e'], active: true, address: { city: 'Portland', zip: '97201' }, items: [{ price: 9, qty: 3 }, { price: 2, qty: 2 }], x: 3 },
  { age: 25, country: 'GB', name: 'Alan', score: 12, tags: [], active: true, address: { city: 'London', zip: 'EC1' }, items: [], x: 1 }
]

const rules = {
  'var': { var: 'age' },
  'nested var': { var: 'address.city' },
  'compare num': { '>': [{ var: 'age' }, 18] },
  'compare str ==': { '==': [{ var: 'country' }, 'US'] },
  'strict ===': { '===': [{ var: 'country' }, 'US'] },
  'between': { '<': [10, { var: 'age' }, 65] },
  'and of compares': { and: [{ '>': [{ var: 'age' }, 18] }, { '==': [{ var: 'country' }, 'US'] }, { var: 'active' }] },
  'or of compares': { or: [{ '<': [{ var: 'age' }, 18] }, { '>': [{ var: 'score' }, 80] }] },
  'not / !!': { and: [{ '!': { var: 'missing' } }, { '!!': { var: 'name' } }] },
  'if / else if chain': { if: [{ '<': [{ var: 'x' }, 5] }, 'small', { '<': [{ var: 'x' }, 10] }, 'medium', 'large'] },
  'in array literal': { in: [{ var: 'country' }, ['US', 'CA', 'MX']] },
  'in string': { in: ['da', { var: 'name' }] },
  'cat': { cat: ['Hello ', { var: 'name' }, ' from ', { var: 'address.city' }] },
  'arithmetic': { '+': [{ var: 'age' }, { '*': [{ var: 'score' }, 2] }, 1] },
  'arithmetic /,%': { '+': [{ '/': [{ var: 'score' }, 4] }, { '%': [{ var: 'age' }, 7] }] },
  'missing': { missing: ['age', 'name', 'nope'] },
  'map': { map: [{ var: 'items' }, { '*': [{ var: 'price' }, { var: 'qty' }] }] },
  'filter': { filter: [{ var: 'items' }, { '>': [{ var: 'price' }, 4] }] },
  'reduce sum': { reduce: [{ var: 'items' }, { '+': [{ var: 'accumulator' }, { '*': [{ var: 'current.price' }, { var: 'current.qty' }] }] }, 0] },
  'some / all': { and: [{ some: [{ var: 'tags' }, { '==': [{ var: '' }, 'a'] }] }, { all: [{ var: 'items' }, { '>': [{ var: 'price' }, 0] }] }] },
  'coalesce ??': { '??': [{ var: 'nope' }, { var: 'nada' }, 'dflt'] },
  'merge + length-ish': { merge: [{ var: 'tags' }, ['z']] },
  'val': { val: ['address', 'city'] },
  'realistic mix': {
    if: [
      { and: [{ '>=': [{ var: 'age' }, 18] }, { in: [{ var: 'country' }, ['US', 'CA']] }, { var: 'active' }] },
      { cat: ['ok:', { var: 'name' }] },
      { '<': [{ var: 'age' }, 18] }, 'minor',
      'rejected'
    ]
  }
}

async function child () {
  const { LogicEngine } = await import(pathToFileURL(path.join(ENGINE_DIR, 'index.js')).href)
  const engine = new LogicEngine()
  if (args.includes('--show')) {
    const real = globalThis.eval
    globalThis.eval = (s) => { console.log('   ' + s.replace(/^\(.*?\) => \s*\(context \) => \{ /, '').replace(/ \}$/, '')); return real(s) }
  }
  const results = {}
  for (const [name, rule] of Object.entries(rules)) {
    if (args.includes('--show')) console.log(name)
    const fn = engine.build(rule)
    let sink = 0
    const N = 300000
    const once = () => {
      const t = process.hrtime.bigint()
      for (let i = 0; i < N; i++) { const r = fn(people[i & 3]); sink += typeof r === 'number' ? r : 1 }
      return Number(process.hrtime.bigint() - t) / N
    }
    once(); once()
    results[name] = Math.min(once(), once(), once(), once(), once())
    if (sink === -1) console.log(sink)
  }
  if (!args.includes('--show')) process.stdout.write('\n@@RESULT@@' + JSON.stringify(results) + '\n')
}

function parent () {
  const targets = args.filter(i => !i.startsWith('--')).map(i => path.resolve(i))
  if (!targets.length) targets.push(root)
  const REPEATS = Number(process.env.REPEATS || 3)
  const all = targets.map(dir => ({ dir, results: null }))
  for (let r = 0; r < REPEATS; r++) {
    for (const target of all) {
      const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child'], { env: { ...process.env, ENGINE_DIR: target.dir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
      const line = run.stdout.split('\n').find(i => i.startsWith('@@RESULT@@'))
      if (!line) throw new Error(`No result from ${target.dir}\n${run.stdout}`)
      const result = JSON.parse(line.slice('@@RESULT@@'.length))
      if (!target.results) target.results = result
      else for (const name of Object.keys(result)) target.results[name] = Math.min(target.results[name], result[name])
    }
  }
  const pad = (s, n) => String(s).padEnd(n)
  console.log(`\nbest of ${REPEATS} processes; ns per call (lower is better)\n`)
  console.log(pad('', 24) + all.map((a, i) => pad(String.fromCharCode(65 + i) + ': ' + path.basename(a.dir).slice(0, 12), 18)).join('') + (all.length > 1 ? 'B vs A' : ''))
  const ratios = []
  for (const name of Object.keys(rules)) {
    const diff = all.length > 1 ? all[1].results[name] / all[0].results[name] : 1
    ratios.push(diff)
    console.log(pad(name, 24) + all.map(a => pad(a.results[name].toFixed(1), 18)).join('') + (all.length > 1 ? `${((diff - 1) * 100).toFixed(0)}%` : ''))
  }
  if (all.length > 1) console.log('\ngeometric mean B vs A: ' + ((Math.exp(ratios.reduce((s, r) => s + Math.log(r), 0) / ratios.length) - 1) * 100).toFixed(1) + '%')
}

if (args.includes('--child') || args.includes('--show')) await child()
else parent()
