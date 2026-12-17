// Benchmarks the engine on the same cases the test suite uses (./suites/**/*.json).
//
//   node bench/suites.bench.js                      # benchmark this checkout
//   node bench/suites.bench.js . /path/to/other     # benchmark each checkout in its own process, then compare them
//   node --cpu-prof bench/suites.bench.js --child   # profile (writes a .cpuprofile in the working directory)
//
// Only cases that the engine answers correctly in a mode are timed in that mode, so a slow "error" path can't skew it.
import fs from 'fs'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { spawnSync } from 'child_process'
import { isDeepStrictEqual } from 'util'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const args = process.argv.slice(2)
const ROUNDS = Number(process.env.ROUNDS || 15)
const ENGINE_DIR = path.resolve(process.env.ENGINE_DIR || root)

function loadCases () {
  const files = fs.readdirSync(path.join(root, 'suites'), { withFileTypes: true }).flatMap(i => {
    if (i.isDirectory()) return fs.readdirSync(path.join(root, 'suites', i.name)).map(j => `${i.name}/${j}`)
    return [i.name]
  }).filter(i => i.endsWith('.json'))
  const cases = []
  for (const file of files) {
    for (const test of JSON.parse(fs.readFileSync(path.join(root, 'suites', file)).toString())) {
      if (typeof test === 'string' || test.error || !('result' in test)) continue
      cases.push({ rule: test.rule, data: test.data === undefined ? {} : test.data, result: test.result })
    }
  }
  return cases
}

const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
const clone = (x) => JSON.parse(JSON.stringify(x))

/** Times `fn` over several rounds and returns the median per-pass time, in milliseconds. Each round repeats `fn` for about 50ms. */
async function time (fn) {
  const probeStart = process.hrtime.bigint()
  await fn() // warm up, and see how long one pass takes
  await fn()
  const one = Number(process.hrtime.bigint() - probeStart) / 2e6
  const inner = Math.max(1, Math.ceil(50 / Math.max(one, 0.001)))
  const rounds = []
  for (let i = 0; i < ROUNDS; i++) {
    const start = process.hrtime.bigint()
    for (let j = 0; j < inner; j++) await fn()
    rounds.push(Number(process.hrtime.bigint() - start) / 1e6 / inner)
  }
  return median(rounds)
}

async function child () {
  const { LogicEngine, AsyncLogicEngine } = await import(pathToFileURL(path.join(ENGINE_DIR, 'index.js')).href)
  const cases = loadCases()
  const results = {}

  for (const [label, create, isAsync] of [['sync', () => new LogicEngine(), false], ['async', () => new AsyncLogicEngine(), true]]) {
    const engine = create()
    const maybe = async (fn) => { try { return await fn() } catch (e) { return Symbol('error') } }

    // Interpreted: the rule object is reused, so this measures the optimized-interpreter path.
    const interpretable = []
    for (const c of cases) if (isDeepStrictEqual(await maybe(() => engine.run(c.rule, c.data)), c.result)) interpretable.push(c)

    // Compiled: build once per case, run many times.
    const compiled = []
    for (const c of interpretable) {
      try {
        const fn = await engine.build(c.rule)
        if (isDeepStrictEqual(await fn(c.data), c.result)) compiled.push({ ...c, fn })
      } catch (e) {}
    }

    results[`${label} interpreted run`] = { cases: interpretable.length, ms: await time(async () => { for (const c of interpretable) await engine.run(c.rule, c.data) }) }
    results[`${label} compiled run`] = { cases: compiled.length, ms: await time(async () => { for (const c of compiled) await c.fn(c.data) }) }

    // Build cost: compile every rule from scratch (fresh copies, so no per-rule caching can help).
    const fresh = compiled.map(c => clone(c.rule))
    // Identical source text is served from V8's eval cache, so this is the cost when the same rules are compiled again.
    results[`${label} compile (eval cache hit)`] = { cases: fresh.length, ms: await time(async () => { for (const rule of fresh) await engine.build(rule) }) }
    // A unique number in the generated source defeats the cache; this is the cost of compiling a rule seen for the first time.
    let uid = 0
    results[`${label} compile (unique source)`] = { cases: fresh.length, ms: await time(async () => { for (const rule of fresh) await engine.build({ if: [{ var: '__bench' }, ++uid, rule] }) }) }

    // Cold interpreted: the first run of a rule has to optimize it.
    const cold = () => compiled.map(c => clone(c.rule))
    const coldRules = cold()
    results[`${label} cold interpreted (optimize + run)`] = {
      cases: coldRules.length,
      ms: await time(async () => {
        const e = create()
        const batch = cold()
        for (let i = 0; i < batch.length; i++) await e.run(batch[i], compiled[i].data)
      })
    }
    void isAsync
  }
  process.stdout.write('\n@@RESULT@@' + JSON.stringify(results) + '\n')
}

function parent () {
  const targets = args.filter(i => !i.startsWith('--')).map(i => path.resolve(i))
  if (!targets.length) targets.push(root)
  const REPEATS = Number(process.env.REPEATS || 4)
  const all = targets.map(dir => ({ dir, results: null }))
  // Alternate between the checkouts, so that drift on the machine hits all of them equally, and keep each metric's best run.
  for (let r = 0; r < REPEATS; r++) {
    for (const target of all) {
      const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child'], {
        env: { ...process.env, ENGINE_DIR: target.dir }, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'inherit']
      })
      const line = run.stdout.split('\n').find(i => i.startsWith('@@RESULT@@'))
      if (!line) throw new Error(`No result from ${target.dir}\n${run.stdout}`)
      const result = JSON.parse(line.slice('@@RESULT@@'.length))
      if (!target.results) target.results = result
      else for (const name of Object.keys(result)) target.results[name].ms = Math.min(target.results[name].ms, result[name].ms)
    }
  }

  const names = Object.keys(all[0].results)
  const pad = (s, n) => String(s).padEnd(n)
  console.log(`\nbest of ${REPEATS} processes x ${ROUNDS} rounds; ms per pass over the cases (lower is better)\n`)
  console.log(pad('', 44) + all.map((a, i) => pad(i === 0 ? 'A: ' + path.basename(a.dir) : String.fromCharCode(65 + i) + ': ' + path.basename(a.dir), 16)).join('') + (all.length > 1 ? 'B vs A' : ''))
  for (const name of names) {
    const cells = all.map(a => pad(`${a.results[name].ms.toFixed(2)} ms`, 16)).join('')
    const diff = all.length > 1 ? `${(((all[1].results[name].ms / all[0].results[name].ms) - 1) * 100).toFixed(1)}%` : ''
    console.log(pad(`${name} (${all[0].results[name].cases})`, 44) + cells + diff)
  }
}

if (args.includes('--child')) await child()
else parent()
