// Property-based tests written as JSON.
//
// A spec file (`*.spec.json`) is a list of specs:
//
//   name     what is being claimed
//   let      values generated first, shared by everything below with `{ "$get": "name" }`
//   define   named generators, used with `{ "$ref": "name" }`, which may refer to themselves
//   rule     the rule to run (a generator)
//   data     the data to run it on (a generator)
//   equals   another rule, which has to come out the same as `rule` on the same data
//   holds    JSON Logic over `{ data, result, error }`, which has to be truthy
//   options  options for the engine, such as limits
//   runs     how many cases to try (200)
//   snapshot how many of them to record (10)
//   errors   'any' if the modes may raise different errors, when more than one part of a rule can fail
//
// In a generator, only the keys below mean anything; everything else is written out as it is.
//
//   { "$int": [min, max] }         { "$bool": true }             { "$oneOf": [a, b, c] }
//   { "$list": [item, min, max] }  { "$string": [alphabet, max] } { "$get": "name" }    { "$ref": "name" }
//
// Every case is run in each mode of the engine, which all have to agree.
import { LogicEngine, AsyncLogicEngine } from '../index.js'

/** How many `$ref`s deep a generator may go before every choice is the simplest one. */
const MAX_REFS = 4

const MODES = []
for (const Engine of [LogicEngine, AsyncLogicEngine]) {
  for (const [how, options] of [
    ['run', { disableInterpretedOptimization: true }],
    ['run', {}],
    ['build', {}],
    ['build', { disableInline: true }]
  ]) MODES.push({ name: `${Engine.name} ${how} ${JSON.stringify(options)}`, Engine, how, options })
}

const clone = (value) => value === undefined ? value : JSON.parse(JSON.stringify(value))

/**
 * A source of choices. Given a list of them it replays it, padding with 0, which is always the simplest choice. That is
 * what makes shrinking possible without each generator knowing how: make the list smaller and generate again.
 */
function chooser (seed, replay) {
  let state = seed
  // Mulberry32: unlike a plain multiplicative generator, seeds that are close together give unrelated choices.
  const random = () => {
    state = (state + 0x6D2B79F5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const made = []
  const next = (count) => {
    const value = replay ? (replay[made.length] || 0) % count : Math.floor(random() * count)
    made.push(value)
    return value
  }
  return { next, made }
}

function generate (template, context, depth = 0) {
  if (Array.isArray(template)) return template.map((item) => generate(item, context, depth))
  if (!template || typeof template !== 'object') return template
  const [key] = Object.keys(template)
  const argument = template[key]
  const { next } = context.choices

  if (key === '$int') {
    const [min, max] = argument
    // Counted outwards from the value closest to zero, so that shrinking goes towards it.
    const origin = Math.min(Math.max(0, min), max)
    const values = [origin]
    for (let step = 1; values.length <= max - min; step++) {
      if (origin + step <= max) values.push(origin + step)
      if (origin - step >= min) values.push(origin - step)
    }
    return values[next(values.length)]
  }
  if (key === '$bool') return Boolean(next(2))
  if (key === '$oneOf') return generate(argument[depth >= MAX_REFS ? 0 : next(argument.length)], context, depth)
  if (key === '$list') {
    const [item, min, max] = argument
    const length = depth >= MAX_REFS ? min : min + next(max - min + 1)
    return Array.from({ length }, () => generate(item, context, depth))
  }
  if (key === '$string') {
    const [alphabet, max] = argument
    return Array.from({ length: next(max + 1) }, () => alphabet[next(alphabet.length)]).join('')
  }
  if (key === '$get') {
    if (!(argument in context.values)) throw new Error(`Nothing is named ${argument}`)
    return clone(context.values[argument])
  }
  if (key === '$ref') {
    if (!context.define[argument]) throw new Error(`Nothing is defined as ${argument}`)
    return generate(context.define[argument], context, depth + 1)
  }

  const result = {}
  // Defined rather than assigned, so that a `__proto__` key stays a key.
  for (const name of Object.keys(template)) Object.defineProperty(result, name, { value: generate(template[name], context, depth), enumerable: true, writable: true, configurable: true })
  return result
}

function createCase (spec, seed, replay) {
  const context = { choices: chooser(seed, replay), define: spec.define || {}, values: {} }
  for (const name of Object.keys(spec.let || {})) context.values[name] = generate(spec.let[name], context)
  const testCase = { rule: generate(spec.rule, context), data: generate(spec.data === undefined ? null : spec.data, context) }
  if (spec.equals !== undefined) testCase.equals = generate(spec.equals, context)
  return { testCase, choices: context.choices.made }
}

/** What a rule comes to, in a form that can be written as JSON. */
async function outcome ({ Engine, how, options }, rule, data, limits) {
  const engine = new Engine(undefined, { ...options, ...limits })
  try {
    let result
    if (how === 'build') result = await (await engine.build(clone(rule)))(clone(data))
    else result = await engine.run(clone(rule), clone(data))
    const text = JSON.stringify(result, (key, value) => {
      // Neither can be recorded, and each would otherwise turn into `null` without a word.
      if (typeof value === 'function' || Number.isNaN(value) || value === Infinity || value === -Infinity) return '\u0000unwritable'
      return value
    })
    if (text === undefined || text.includes('\\u0000unwritable')) return { crash: `a result that is not JSON: ${String(result)}` }
    // This also reads `-0` as `0`, which the modes do not always agree on.
    return { result: JSON.parse(text) }
  } catch (error) {
    if (Number.isNaN(error)) return { error: { type: 'NaN' } }
    if (error && typeof error.type === 'string') return { error: { type: error.type } }
    return { crash: String((error && error.stack) || error) }
  }
}

const same = (a, b) => {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && same(a[key], b[key]))
}

// The engine that judges is the plainest one there is, so that fewer of the things under test take part.
const judge = new LogicEngine(undefined, { disableInterpretedOptimization: true })
judge.addMethod('same', ([a, b]) => same(a, b))

/** Why a case fails, or nothing if it passes. */
async function check (spec, testCase) {
  const { rule, data, equals } = testCase
  const show = JSON.stringify
  const first = await outcome(MODES[0], rule, data, spec.options)
  for (const mode of MODES) {
    const got = mode === MODES[0] ? first : await outcome(mode, rule, data, spec.options)
    if (got.crash) return { reason: `${mode.name} crashed: ${got.crash}` }
    if (!same(got, first) && !(spec.errors === 'any' && got.error && first.error)) return { reason: `the modes disagree.\n  ${MODES[0].name}: ${show(first)}\n  ${mode.name}: ${show(got)}` }
    if (equals !== undefined) {
      const other = await outcome(mode, equals, data, spec.options)
      if (!same(got, other) && !(spec.errors === 'any' && got.error && other.error)) return { reason: `${mode.name}: the two rules differ.\n  rule:   ${show(got)}\n  equals: ${show(other)}` }
    }
  }
  if (spec.holds !== undefined) {
    const about = { data, result: first.result === undefined ? null : first.result, error: first.error ? first.error.type : null }
    if (!judge.truthy(judge.run(spec.holds, about))) return { reason: `\`holds\` is false for ${show(about)}` }
  }
  return { outcome: first }
}

/** Looks for a smaller list of choices that still fails. */
async function shrink (spec, choices) {
  let best = choices
  let failure
  let attempts = 2000
  const tryChoices = async (candidate) => {
    if (attempts-- <= 0) return false
    const { testCase, choices: used } = createCase(spec, 0, candidate)
    const smaller = used.length < best.length || (used.length === best.length && used.some((value, i) => value < best[i] && used.slice(0, i).every((v, j) => v === best[j])))
    if (!smaller) return false
    const { reason } = await check(spec, testCase)
    if (!reason) return false
    best = used
    failure = { testCase, reason }
    return true
  }
  // Once the attempts run out nothing more changes, which ends the loop.
  for (let changed = true; changed;) {
    changed = false
    for (const size of [8, 4, 2, 1]) {
      for (let i = best.length - size; i >= 0; i--) {
        if (await tryChoices([...best.slice(0, i), ...best.slice(i + size)])) changed = true
      }
    }
    for (let i = 0; i < best.length; i++) {
      for (const value of [0, best[i] >> 1, best[i] - 1]) {
        if (value >= 0 && value < best[i] && await tryChoices([...best.slice(0, i), value, ...best.slice(i + 1)])) {
          changed = true
          break
        }
      }
    }
  }
  return failure
}

/** The seed of a case depends on its spec alone, so that adding a spec leaves the others as they were. */
function seedFor (name, index) {
  let hash = 0
  for (const char of `${name}#${index}`) hash = (hash * 31 + char.charCodeAt(0)) % 2147483647
  return hash
}

/**
 * Runs a spec, and returns what to record for it. Throws with the smallest failing case it can find.
 * @returns {Promise<object[]>}
 */
export async function runSpec (spec) {
  const recorded = new Map()
  for (let index = 0; index < (spec.runs || 200); index++) {
    const { testCase, choices } = createCase(spec, seedFor(spec.name, index))
    const { reason, outcome: result } = await check(spec, testCase)
    if (reason) {
      const smallest = (await shrink(spec, choices)) || { testCase, reason }
      throw new Error(`${spec.name}\n${JSON.stringify(smallest.testCase)}\n${smallest.reason}`)
    }
    const key = JSON.stringify([testCase.rule, testCase.data])
    if (recorded.size < (spec.snapshot === undefined ? 10 : spec.snapshot) && !recorded.has(key)) {
      recorded.set(key, { description: spec.name, rule: testCase.rule, data: testCase.data, ...result })
    }
  }
  return [...recorded.values()]
}
