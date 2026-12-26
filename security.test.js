// Regression and fuzz tests for code injection into the compiler, and for rules reaching the prototype chain.
import assert from 'assert'
import { LogicEngine, AsyncLogicEngine } from './index.js'
import { asLogicAsync } from './asLogic.js'

// Anything that executes one of the canary payloads below sets this.
const CANARY = '__jsonLogicEnginePwned'
const payloads = [
  `"+(globalThis.${CANARY}=1)+"`,
  `'+(globalThis.${CANARY}=1)+'`,
  `\`+(globalThis.${CANARY}=1)+\``,
  `");globalThis.${CANARY}=1;("`,
  `\\");globalThis.${CANARY}=1;//`,
  `*/(globalThis.${CANARY}=1)/*`,
  `\n(globalThis.${CANARY}=1)//`,
  `\u2028globalThis.${CANARY}=1//`,
  `]),(globalThis.${CANARY}=1),([`,
  '${globalThis.' + CANARY + '=1}'
]
// Strings that are special to String#replace, to the compiler's own bookkeeping, or to JS string syntax.
const specials = ["$'", '$`', '$&', '$$', '$1', '__%%%0%%%__', '__%%%1%%%__', '\u0000', '\u00000\u0000', '\u00001\u0000', '\\', '\\u0022', '"', "'", '`', '\r\n', '\u2029', '</script>', '__proto__', 'constructor', 'prototype']

const clean = () => { delete globalThis[CANARY] }
const assertClean = (context) => assert.strictEqual(globalThis[CANARY], undefined, `Injected code ran: ${context}`)

function makeEngines () {
  const configs = [
    ['sync', () => new LogicEngine()],
    ['sync, no interpreted optimization', () => new LogicEngine(undefined, { disableInterpretedOptimization: true })],
    ['sync, permissive', () => new LogicEngine(undefined, { permissive: true })],
    ['async', () => new AsyncLogicEngine()],
    ['async, no interpreted optimization', () => new AsyncLogicEngine(undefined, { disableInterpretedOptimization: true })],
    ['async, permissive', () => new AsyncLogicEngine(undefined, { permissive: true })],
    ['async, no inlining', () => new AsyncLogicEngine(undefined, { disableInline: true })]
  ]
  return configs.map(([name, create]) => {
    const engine = create()
    // A deterministic method returning whatever it is given; the shape of a lookup / translate / config-fetching method.
    engine.addMethod('echo', ([x]) => x, { deterministic: true, sync: true })
    if (engine instanceof AsyncLogicEngine) engine.addMethod('lookup', async ([x]) => x, { deterministic: true, async: true })
    else engine.addMethod('lookup', ([x]) => x, { deterministic: true })
    return { name, engine }
  })
}

const engines = makeEngines()

/** Runs the rule interpreted, and compiled. */
async function runBoth (engine, rule, data) {
  const interpreted = await engine.run(rule, data)
  const compiled = await (await engine.build(rule))(data)
  return { interpreted, compiled }
}

describe('async results are never spliced into the compiled code as source', () => {
  beforeEach(clean)
  afterEach(clean)

  const asyncEngines = engines.filter(i => i.engine instanceof AsyncLogicEngine)

  for (const { name, engine } of asyncEngines) {
    describe(name, () => {
      for (const payload of [...specials, ...payloads]) {
        test(`result ${JSON.stringify(payload)}`, async () => {
          // The async call is not inlined away because the condition depends on the data.
          const rule = { if: [{ var: 'flag' }, { lookup: [payload] }, `literal ${payload} literal`] }
          for (const flag of [true, false]) {
            const { interpreted, compiled } = await runBoth(engine, rule, { flag })
            const expected = flag ? payload : `literal ${payload} literal`
            assert.strictEqual(interpreted, expected)
            assert.strictEqual(compiled, expected)
          }
          assertClean(payload)
        })

        test(`literal ${JSON.stringify(payload)} next to a result`, async () => {
          const rule = { if: [{ var: 'flag' }, payload, { lookup: [payload] }, { cat: [payload, { lookup: ['b'] }, payload] }] }
          for (const flag of [true, false]) {
            const { interpreted, compiled } = await runBoth(engine, rule, { flag })
            assert.strictEqual(interpreted, flag ? payload : `${payload}b${payload}`)
            assert.strictEqual(compiled, interpreted)
          }
          assertClean(payload)
        })
      }

      test('a literal that looks like a placeholder does not take the place of a real one', async () => {
        for (const text of ['__%%%0%%%__', '__%%%1%%%__', '\u00000\u0000', '\u00001\u0000']) {
          const rule = { if: [{ var: 'flag' }, text, [{ lookup: ['first'] }, text, { lookup: ['second'] }, { var: 'flag' }]] }
          const { interpreted, compiled } = await runBoth(engine, rule, { flag: false })
          assert.deepStrictEqual(interpreted, ['first', text, 'second', false])
          assert.deepStrictEqual(compiled, interpreted)
        }
      })

      test('the original proof of concept', async () => {
        const rule = { if: [{ var: 'flag' }, { lookup: ["$'"] }, `+(globalThis.${CANARY}=1)+`] }
        const compiled = await engine.build(rule)
        assert.strictEqual(await compiled({ flag: true }), "$'")
        assert.strictEqual(await compiled({ flag: false }), `+(globalThis.${CANARY}=1)+`)
        assertClean('proof of concept')
      })
    })
  }
})

const outcomeOf = async (fn) => { try { return { value: await fn() } } catch (error) { return { threw: true, error } } }

describe('rules cannot reach the prototype chain through data', () => {
  const protoPaths = [
    '__proto__', 'constructor', 'constructor.prototype', 'constructor.constructor', 'a.__proto__', 'a.constructor.prototype',
    'a.__proto__.constructor', 'a.b.__proto__', 'a.b.constructor.prototype', 'items.0.__proto__', 'items.constructor.prototype',
    'str.constructor.prototype', 'str.__proto__', 'a\\.b.__proto__'
  ]
  const data = { a: { b: {} }, items: [{}], str: 'text' }
  const isPrototype = (value) => typeof value === 'function' || (value && typeof value === 'object' && (value === Object.prototype || value === Array.prototype || value === String.prototype || value === Function.prototype))

  function rulesFor (path) {
    const parts = path.split('.')
    return [
      { var: path },
      { var: [path] },
      { var: [path, 'fallback'] },
      { val: parts },
      { val: [parts] },
      { val: path },
      { get: [data, path] },
      // keys that are only known at runtime cannot be handled when compiling, so the methods must check as well
      { var: { cat: parts.flatMap((p, i) => i ? ['.', p] : [p]) } },
      { val: parts.map(p => ({ cat: [p] })) },
      { map: [[data], { var: path }] },
      { map: [[data], { val: parts }] },
      { reduce: [[data], { var: path }, null] }
    ]
  }

  for (const { name, engine } of engines) {
    describe(name, () => {
      for (const path of protoPaths) {
        test(path, async () => {
          for (const rule of rulesFor(path)) {
            let { interpreted, compiled } = { interpreted: undefined, compiled: undefined }
            try { interpreted = await engine.run(rule, data) } catch (e) { interpreted = 'threw' }
            try { compiled = await (await engine.build(rule))(data) } catch (e) { compiled = 'threw' }
            for (const result of [interpreted, compiled]) {
              const values = Array.isArray(result) ? result : [result]
              for (const value of values) assert.ok(!isPrototype(value), `${JSON.stringify(rule)} returned a prototype object or function`)
            }
          }
        })
      }

      test('own properties with those names still work', async () => {
        const owned = JSON.parse('{"constructor":{"prototype":5,"name":"n"},"__proto__":6,"prototype":7}')
        assert.strictEqual(Object.getPrototypeOf(owned), Object.prototype)
        for (const [rule, expected] of [
          [{ var: 'constructor.prototype' }, 5],
          [{ var: 'constructor.name' }, 'n'],
          [{ var: '__proto__' }, 6],
          [{ var: 'prototype' }, 7],
          [{ val: ['constructor', 'prototype'] }, 5],
          [{ val: 'prototype' }, 7],
          [{ val: '__proto__' }, 6],
          [{ var: { cat: ['proto', 'type'] } }, 7],
          [{ get: [{ var: '' }, 'constructor.prototype'] }, 5],
          [{ missing: ['constructor', 'prototype'] }, []]
        ]) {
          const { interpreted, compiled } = await runBoth(engine, rule, owned)
          assert.deepStrictEqual(interpreted, expected, JSON.stringify(rule))
          assert.deepStrictEqual(compiled, expected, JSON.stringify(rule))
        }
      })

      test('missing does not find inherited keys', async () => {
        for (const keys of [['__proto__'], ['constructor'], ['constructor', '__proto__'], ['a.__proto__']]) {
          const { interpreted, compiled } = await runBoth(engine, { missing: keys }, data)
          assert.deepStrictEqual(interpreted, keys)
          assert.deepStrictEqual(compiled, keys)
        }
      })

      test('defaults are returned for a path that only exists on the prototype chain', async () => {
        for (const rule of [{ var: ['constructor.prototype', 'dflt'] }, { var: ['a.__proto__', 'dflt'] }, { val: ['a', '__proto__'] }]) {
          const { interpreted, compiled } = await runBoth(engine, rule, data)
          assert.ok(interpreted === null || interpreted === 'dflt', JSON.stringify(rule))
          assert.strictEqual(compiled, interpreted, JSON.stringify(rule))
        }
      })

      test('names on the prototype chain are not operators', async () => {
        for (const op of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', '__proto__', '__defineGetter__', '__lookupGetter__']) {
          const rule = JSON.parse(`{ ${JSON.stringify(op)}: [1] }`)
          const seen = []
          for (const attempt of [() => engine.run(rule, {}), async () => (await engine.build(rule))({})]) {
            try { seen.push(await attempt()) } catch (e) { seen.push(e) }
          }
          // The permissive engines treat unknown keys as data; the strict ones refuse them.
          for (const result of seen) {
            if (result instanceof Error || (result && result.type === 'Unknown Operator')) continue
            assert.deepStrictEqual(JSON.parse(JSON.stringify(result)), rule, `${op} was treated as an operator`)
          }
        }
      })
    })
  }

  test('engines do not expose inherited names as methods', () => {
    for (const { engine } of engines) {
      assert.strictEqual(Object.getPrototypeOf(engine.methods), null)
      for (const name of Object.getOwnPropertyNames(Object.prototype)) assert.strictEqual(engine.methods[name], undefined, name)
    }
  })

  test('a name that is added to Object.prototype later does not become an operator either', async () => {
    let ran = false
    Object.prototype.addedLater = () => { ran = true; return 'ran' } // eslint-disable-line no-extend-native
    try {
      for (const { engine } of engines) {
        for (const attempt of [() => engine.run({ addedLater: [1] }, {}), async () => (await engine.build({ addedLater: [1] }))({})]) {
          const result = await outcomeOf(attempt)
          // Either it is refused, or (where unknown keys are data) it is returned as data. It is never called.
          assert.ok(result.threw || JSON.stringify(result.value) === '{"addedLater":[1]}', `${engine.constructor.name}: ${JSON.stringify(result)}`)
        }
      }
      assert.strictEqual(ran, false, 'the added function was called as an operator')
    } finally {
      delete Object.prototype.addedLater
    }
  })

  test('asLogic engines do not treat inherited names as operators', async () => {
    const run = await asLogicAsync({ add: (a, b) => a + b }, ['var'])
    for (const op of ['constructor', 'toString', '__proto__']) {
      await assert.rejects(async () => (await run(JSON.parse(`{ ${JSON.stringify(op)}: [1] }`)))({}))
    }
    assert.strictEqual(await (await run({ add: [1, 2] }))({}), 3)
  })
})

describe('fuzzing the compiler with hostile strings', () => {
  // A small seeded generator so that failures are reproducible.
  function random (seed) {
    return () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
  }

  const fuzzEngines = engines
  const operators = new Set()
  for (const { engine } of fuzzEngines) Object.keys(engine.methods).forEach(i => operators.add(i))
  // These can make the generated rules run for a very long time or throw by design.
  const skip = new Set(['throw'])
  const operatorList = [...operators].filter(i => !skip.has(i)).sort()

  function generate (rand, depth) {
    const pick = (list) => list[Math.floor(rand() * list.length)]
    const hostile = () => {
      const parts = []
      const count = 1 + Math.floor(rand() * 3)
      for (let i = 0; i < count; i++) parts.push(pick([...payloads, ...specials, 'a', 'b.c', 'x y', '']))
      return parts.join(rand() < 0.3 ? '.' : '')
    }
    const roll = rand()
    if (depth <= 0 || roll < 0.2) {
      return pick([hostile, hostile, hostile, () => Math.floor(rand() * 10) - 3, () => rand() < 0.5, () => null, () => 1.5, () => 'a'])()
    }
    if (roll < 0.35) return Array.from({ length: Math.floor(rand() * 4) }, () => generate(rand, depth - 1))
    if (roll < 0.45) {
      // An object with hostile keys; it is either data (permissive engines), an unknown operator, or a custom operator.
      const object = {}
      const count = 1 + Math.floor(rand() * 2)
      for (let i = 0; i < count; i++) Object.defineProperty(object, hostile(), { value: generate(rand, depth - 1), enumerable: true, writable: true, configurable: true })
      return object
    }
    const operator = rand() < 0.15 ? pick(['lookup', 'echo']) : pick(operatorList)
    const args = rand() < 0.2 ? generate(rand, depth - 1) : Array.from({ length: Math.floor(rand() * 4) }, () => generate(rand, depth - 1))
    return { [operator]: args }
  }

  const ITERATIONS = 400
  const data = { a: 1, b: { c: [1, 2, 3] }, flag: true, 'x y': 'z', arr: [{ a: 1 }, { a: 2 }] }

  for (const { name, engine } of fuzzEngines) {
    test(`${name}: generated code is always valid, and nothing injected runs`, async () => {
      clean()
      const rand = random(0x5eed + name.length)
      let built = 0
      for (let i = 0; i < ITERATIONS; i++) {
        const rule = generate(rand, 3)
        const label = () => JSON.stringify(rule)
        for (const attempt of [
          () => engine.run(rule, data),
          async () => {
            const fn = await engine.build(rule)
            built++
            return typeof fn === 'function' ? fn(data) : fn
          }
        ]) {
          try {
            await attempt()
          } catch (err) {
            // Bad arguments and unknown operators are expected. Syntax and reference errors would mean that the
            // generated code was malformed, which is what an injection looks like.
            assert.ok(!(err instanceof SyntaxError) && !(err instanceof ReferenceError), `Generated invalid code (${err && err.message}) for ${label()}`)
          }
          assertClean(label())
          // A promise that rejects without a handler terminates the process (and fails the test runner); this gives it
          // the chance to be reported while the rule that caused it is still the current one.
          await new Promise(resolve => setImmediate(resolve))
        }
      }
      assert.ok(built > ITERATIONS / 4, 'too few rules compiled for the fuzzing to mean anything')
    })
  }
})

describe('a rule that fails to compile cannot crash the process', () => {
  test('async calls that were already started do not leave unhandled rejections', async () => {
    const engine = new AsyncLogicEngine()
    engine.addMethod('boom', async () => { throw new Error('async failure') }, { deterministic: true, async: true })
    const unhandled = []
    const listener = (reason) => unhandled.push(reason)
    process.on('unhandledRejection', listener)
    try {
      // `boom` starts running while the rule is compiled, then compiling fails on the unknown operator.
      await assert.rejects(engine.build([{ boom: [] }, { nope: 1 }]), { type: 'Unknown Operator' })
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.deepStrictEqual(unhandled, [])
    } finally {
      process.off('unhandledRejection', listener)
    }
  })
})
