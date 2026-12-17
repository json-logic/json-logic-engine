// Compiled logic has to give the answer the interpreter gives, including when it throws.
import assert from 'assert'
import { LogicEngine, AsyncLogicEngine } from './index.js'

const engines = [
  ['sync', new LogicEngine(undefined, { disableInterpretedOptimization: true })],
  ['sync, optimized', new LogicEngine()],
  ['async', new AsyncLogicEngine(undefined, { disableInterpretedOptimization: true })],
  ['async, optimized', new AsyncLogicEngine()]
]

const outcome = async (fn) => {
  try {
    return { value: await fn() }
  } catch (error) {
    // Errors are compared by what kind they are; the same mistake can be worded differently by the interpreter and by the engine.
    return { threw: Number.isNaN(error) ? 'NaN' : (error && error.type) || (error instanceof Error ? 'Error' : String(error)) }
  }
}

/** The interpreter and the compiler must agree; returns what they agreed on. */
async function parity (engine, rule, data) {
  const interpreted = await outcome(() => engine.run(rule, data))
  const compiled = await outcome(async () => (await engine.build(rule))(data))
  assert.deepStrictEqual(compiled, interpreted, `${JSON.stringify(rule)} with ${JSON.stringify(data)}`)
  return interpreted
}

const each = (fn) => { for (const [name, engine] of engines) test(name, () => fn(engine)) }

describe('comparisons check both operands, however they are produced', () => {
  const cases = [
    [{ '>': [{ var: 'a' }, { var: 'b' }] }, { a: 'x', b: 5 }, { threw: 'NaN' }],
    [{ '<': [{ var: 'a' }, { var: 'b' }] }, { a: 5, b: 'x' }, { threw: 'NaN' }],
    [{ '>=': [{ var: 'a' }, { var: 'b' }] }, { a: {}, b: 5 }, { threw: 'NaN' }],
    [{ '==': [{ var: 'a' }, { var: 'b' }] }, { a: 'x', b: 5 }, { threw: 'NaN' }],
    [{ '!=': [{ var: 'a' }, { val: 'b' }] }, { a: [], b: 1 }, { threw: 'NaN' }],
    [{ '<': [{ var: 'a' }, { var: 'b' }, { var: 'c' }] }, { a: 1, b: 'x', c: 5 }, { threw: 'NaN' }],
    [{ '>': [{ var: 'a' }, { var: 'b' }] }, { a: 7, b: '5' }, { value: true }],
    [{ '>': [{ var: 'a' }, { var: 'b' }] }, { a: 'b', b: 'a' }, { value: true }],
    [{ '==': [{ var: 'a' }, { var: 'b' }] }, { a: null, b: 0 }, undefined],
    [{ '<=': [{ var: 'a' }, { var: 'b' }] }, { a: null, b: null }, { value: true }]
  ]
  cases.forEach(([rule, data, expected], i) => {
    describe(`${JSON.stringify(rule)} ${JSON.stringify(data)}`, () => each(async (engine) => {
      const result = await parity(engine, rule, data)
      if (expected) assert.deepStrictEqual(result, expected)
    }))
  })

  describe('chains follow the interpreter: the first operand is only checked on the first link, and nulls are not adjusted', () => {
    const chains = [
      [{ '<': [0, { var: 'n' }, { var: 'x' }] }, { n: null, x: '.' }],
      [{ '<': [1, { var: 'n' }, 10] }, { n: 5 }],
      [{ '<': [1, { var: 'n' }, 10] }, { n: 10 }],
      [{ '<': [1, { var: 'n' }, 10] }, { n: '5' }],
      [{ '<=': [{ var: 'a' }, { var: 'b' }, { var: 'c' }, { var: 'd' }] }, { a: 1, b: 2, c: 2, d: 3 }],
      [{ '<=': [{ var: 'a' }, { var: 'b' }, { var: 'c' }, { var: 'd' }] }, { a: 1, b: 2, c: 1, d: 3 }],
      [{ '==': [{ var: 'a' }, { var: 'b' }, { var: 'c' }] }, { a: 1, b: 1, c: 1 }],
      [{ '!=': [{ var: 'a' }, { var: 'b' }, { var: 'c' }] }, { a: 1, b: 2, c: 1 }],
      [{ '>': [{ var: 'a' }, { var: 'b' }, { if: [{ var: 'z' }, 1, { '<': [1, { var: 'a' }, 100] }] }] }, { a: 5, b: 1, z: false }]
    ]
    chains.forEach(([rule, data]) => {
      describe(`${JSON.stringify(rule)} ${JSON.stringify(data)}`, () => each((engine) => parity(engine, rule, data)))
    })
  })

  describe('strict comparisons around operands that compile to a ternary', () => {
    const rules = [
      [{ '===': [{ and: [1, 0] }, 0] }, {}],
      [{ '===': [{ or: [0, 2] }, 2] }, {}],
      [{ '!==': [{ or: [{ var: 'a' }, 2] }, 2] }, { a: 0 }],
      [{ '===': [{ if: [{ var: 'a' }, 'x', 'y'] }, { if: [{ var: 'b' }, 'x', 'y'] }] }, { a: 1, b: 0 }],
      [{ '===': [{ '??': [{ var: 'a' }, 3] }, 3] }, {}]
    ]
    rules.forEach(([rule, data]) => {
      describe(JSON.stringify(rule), () => each(async (engine) => {
        const result = await parity(engine, rule, data)
        assert.ok('value' in result)
      }))
    })
  })

  describe('engines with their own truthy are asked about every condition', () => {
    for (const create of [() => new LogicEngine(undefined, { disableInterpretedOptimization: true }), () => new AsyncLogicEngine(undefined, { disableInterpretedOptimization: true })]) {
      test(create().constructor.name, async () => {
        const engine = create()
        const asked = []
        engine.truthy = (value) => { asked.push(value); return value === 'yes' }
        for (const rule of [{ if: [{ '>': [{ var: 'a' }, 1] }, 'a', 'b'] }, { and: [{ '>': [{ var: 'a' }, 1] }, { var: 'c' }] }, { '!': { '>': [{ var: 'a' }, 1] } }, { or: [{ '>': [{ var: 'a' }, 1] }, 'yes'] }]) {
          const interpreted = await engine.run(rule, { a: 5, c: 'yes' })
          asked.length = 0
          const compiled = await (await engine.build(rule))({ a: 5, c: 'yes' })
          assert.deepStrictEqual(compiled, interpreted, JSON.stringify(rule))
          assert.ok(asked.length > 0, `truthy was not asked for ${JSON.stringify(rule)}`)
        }
      })
    }
  })
})

describe('cat leaves out null, like the interpreter', () => {
  const rules = [
    [{ cat: ['a', { var: 'nope' }, 'b'] }, {}],
    [{ cat: [{ var: 'x' }, { var: 'nope' }] }, { x: 1 }],
    [{ cat: ['a', null, { var: 'x' }] }, { x: 'z' }],
    [{ cat: [{ var: 'x' }, null] }, { x: 'z' }],
    [{ cat: [{ var: 'x' }, true, 1.5, [1, 2], { var: 'y' }] }, { x: null, y: false }],
    [{ cat: [{ var: 'x' }, { var: 'y' }, { var: 'z' }] }, { x: 0, y: '', z: [] }]
  ]
  rules.forEach(([rule, data]) => {
    describe(`${JSON.stringify(rule)} ${JSON.stringify(data)}`, () => each((engine) => parity(engine, rule, data)))
  })
})

describe('var uses its default only for a value that is not there', () => {
  const rules = [
    [{ var: ['a', 5] }, { a: null }, null],
    [{ var: ['a', 5] }, {}, 5],
    [{ var: ['a', 5] }, { a: 0 }, 0],
    [{ var: ['a', 5] }, { a: false }, false],
    [{ var: ['a.b', 5] }, { a: { b: null } }, null],
    [{ var: ['a.b', 5] }, { a: null }, 5],
    [{ var: ['a.b', 5] }, { a: {} }, 5],
    [{ var: ['a', null] }, {}, null]
  ]
  rules.forEach(([rule, data, expected]) => {
    describe(`${JSON.stringify(rule)} ${JSON.stringify(data)}`, () => each(async (engine) => {
      assert.deepStrictEqual(await parity(engine, rule, data), { value: expected })
    }))
  })
})

describe('in with a list of literals', () => {
  const lists = [
    [],
    ['US'],
    ['US', 'CA', 'MX'],
    [1, 2, 3],
    [null, 'a', 0, false, true, ''],
    Array.from({ length: 16 }, (_, i) => 'v' + i),
    Array.from({ length: 17 }, (_, i) => 'v' + i)
  ]
  const probes = ['US', 'MX', 'v0', 'v15', 'v16', 'nope', 1, 3, 0, '', false, true, null, undefined]
  lists.forEach((list) => {
    describe(`${list.length} items`, () => each(async (engine) => {
      for (const probe of probes) {
        const data = probe === undefined ? {} : { x: probe }
        const result = await parity(engine, { in: [{ var: 'x' }, list] }, data)
        assert.strictEqual(result.value, list.includes(probe === undefined ? null : probe), JSON.stringify([list, probe]))
      }
    }))
  })

  describe('the operand is evaluated once, and strings are searched as before', () => {
    each(async (engine) => {
      assert.deepStrictEqual(await parity(engine, { in: [{ var: 'x' }, ['a', 'b']] }, { x: 'b' }), { value: true })
      assert.deepStrictEqual(await parity(engine, { in: ['ell', { var: 'x' }] }, { x: 'hello' }), { value: true })
      assert.deepStrictEqual(await parity(engine, { in: [1, { var: 'list' }] }, { list: [1, 2] }), { value: true })
    })
  })
})

describe('missing', () => {
  const data = [
    {},
    { a: 1, b: 2 },
    { a: null, b: 0, c: '', d: false },
    { a: { b: { c: 1 } }, x: { y: null } },
    { a: 0 },
    { a: '' },
    { a: false },
    { a: { b: 0 } },
    { arr: [1, 2], s: 'text' },
    { 'a.b': 1, a: { b: 2 } },
    null
  ]
  const lists = [
    [],
    ['a'],
    ['a', 'b'],
    ['a', 'b', 'c', 'd'],
    ['b', 'a'],
    ['a', 'a'],
    ['a.b'],
    ['a.b.c', 'a.b', 'x.y', 'x.y.z'],
    ['arr.0', 'arr.5', 'arr.length', 's.length'],
    ['a\\.b'],
    [0, 1],
    ['q"uote', "it's", 'back\\slash', 'new\nline'],
    ['__proto__', 'constructor', 'a.__proto__', 'a.constructor.prototype', 'toString'],
    [''],
    ['', 'a'],
    ['a', '', 'b'],
    [1.5, '', '.', '..', 'a.', '.a']
  ]
  lists.forEach((list) => {
    describe(JSON.stringify(list), () => each(async (engine) => {
      for (const d of data) await parity(engine, { missing: list }, d)
    }))
  })

  describe('a rule that works out the keys when it runs', () => each(async (engine) => {
    for (const d of data) await parity(engine, { missing: { var: 'keys' } }, { ...d, keys: ['a', 'b'] })
  }))

  describe('inside missing_some', () => each(async (engine) => {
    for (const d of data) {
      await parity(engine, { missing_some: [1, ['a', 'b', 'c']] }, d)
      await parity(engine, { missing_some: [2, ['a.b', 'x.y']] }, d)
    }
  }))

  test('keeps the key as it was written, and in order', async () => {
    const engine = new LogicEngine()
    assert.deepStrictEqual(await engine.build({ missing: ['z', 'a', 2, 'y'] })({ a: 1 }), ['z', 2, 'y'])
  })
})

describe('map, and the other array operators, with the mapper inside the loop', () => {
  const rules = [
    { map: [{ var: 'a' }, { '*': [{ var: '' }, 2] }] },
    { map: [{ var: 'a' }, { cat: ['<', { var: '' }, '>'] }] },
    { map: [{ var: 'objs' }, { '+': [{ var: 'p' }, { var: 'q' }] }] },
    { map: [{ var: 'a' }, { val: [[1], 'index'] }] },
    { map: [{ var: 'a' }, { map: [[1, 2], { '+': [{ var: '' }, { val: [[1], 'index'] }] }] }] },
    { map: [{ var: 'a' }, { if: [{ '>': [{ var: '' }, 1] }, 'big', 'small'] }] },
    { map: [{ var: 'a' }, 7] },
    { map: [{ var: 'a' }, { '+': [{ var: '' }, { var: '../x' }] }] },
    { map: [{ var: 'a' }, { '+': [{ var: '' }, { var: '../../x' }] }] },
    { filter: [{ var: 'a' }, { '>': [{ var: '' }, 1] }] },
    { filter: [{ var: 'a' }, { var: '' }] },
    { filter: [{ var: 'objs' }, { '>': [{ var: 'p' }, { var: '../x' }] }] },
    { some: [{ var: 'a' }, { '>': [{ var: '' }, 2] }] },
    { some: [{ var: 'a' }, { var: '' }] },
    { all: [{ var: 'a' }, { '>': [{ var: '' }, 0] }] },
    { none: [{ var: 'a' }, { '>': [{ var: '' }, 2] }] },
    { reduce: [{ var: 'a' }, { '+': [{ var: 'accumulator' }, { var: 'current' }] }, 0] },
    { reduce: [{ var: 'a' }, { cat: [{ var: 'accumulator' }, { var: 'current' }] }, ''] },
    { reduce: [{ var: 'objs' }, { '+': [{ var: 'accumulator' }, { '*': [{ var: 'current.p' }, { var: 'current.q' }] }] }, 0] },
    { reduce: [{ var: 'a' }, { '+': [{ var: 'accumulator' }, { var: '../x' }] }, 0] },
    { reduce: [{ var: 'a' }, { if: [{ '>': [{ var: 'current' }, { var: 'accumulator' }] }, { var: 'current' }, { var: 'accumulator' }] }] }
  ]
  const inputs = [{ a: [1, 2, 3], objs: [{ p: 5, q: 2 }, { p: 1, q: 1 }], x: 10 }, { a: [], objs: [], x: 1 }, { a: null, objs: null }, { a: [0, 1] }, {}]
  rules.forEach((rule) => {
    describe(JSON.stringify(rule), () => each(async (engine) => {
      for (const data of inputs) await parity(engine, rule, data)
    }))
  })

  test('arrays with holes keep their holes, like the built-in map', async () => {
    const engine = new LogicEngine()
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 3]
    const compiled = (await engine.build({ map: [{ var: 'a' }, { '*': [{ var: '' }, 2] }] }))({ a: sparse })
    assert.deepStrictEqual(Object.keys(compiled), Object.keys(sparse.map(x => x * 2)))
    assert.deepStrictEqual(compiled.length, 3)
  })

  test('all treats a missing list as an empty one, in both engines', async () => {
    for (const [, engine] of engines) {
      assert.deepStrictEqual(await parity(engine, { all: [{ var: 'nope' }, { '>': [{ var: '' }, 0] }] }, {}), { value: false })
      assert.deepStrictEqual(await parity(engine, { all: [{ var: 'a' }, { '>': [{ var: '' }, 0] }] }, { a: [] }), { value: false })
      assert.deepStrictEqual(await parity(engine, { all: [{ var: 'a' }, { '>': [{ var: '' }, 0] }] }, { a: [1] }), { value: true })
    }
  })

  test('a mapper that is async still works in an async engine', async () => {
    const engine = new AsyncLogicEngine()
    engine.addMethod('double', async ([x]) => x * 2, { async: true })
    const rule = { map: [{ var: 'a' }, { double: [{ var: '' }] }] }
    assert.deepStrictEqual(await (await engine.build(rule))({ a: [1, 2, 3] }), [2, 4, 6])
    assert.deepStrictEqual(await (await engine.build({ reduce: [{ var: 'a' }, { '+': [{ var: 'accumulator' }, { double: [{ var: 'current' }] }] }, 0] }))({ a: [1, 2, 3] }), 12)
    assert.deepStrictEqual(await (await engine.build({ filter: [{ var: 'a' }, { '>': [{ double: [{ var: '' }] }, 2] }] }))({ a: [1, 2, 3] }), [2, 3])
  })
})

describe('pipe in an async engine, with an async call inside a step', () => {
  test('is compiled, and gives what the interpreter gives', async () => {
    const engine = new AsyncLogicEngine(undefined, { disableInterpretedOptimization: true })
    engine.addMethod('lookup', async ([x]) => x, { deterministic: true, async: true })
    for (const rule of [
      { pipe: [{ missing: [] }, { exists: [{ lookup: [false, 0, 'x'] }, [-2]] }] },
      { pipe: [{ var: 'a' }, { '+': [{ var: '' }, { lookup: [5] }] }] },
      { pipe: [[1, 2], { map: [{ var: '' }, { '+': [{ var: '' }, { lookup: [1] }] }] }] }
    ]) await parity(engine, rule, { a: 2 })
  })
})

describe('compiled functions keep their temporaries to themselves', () => {
  each(async (engine) => {
    // Comparison chains, missing, and iterators all use temporaries, in the same function and nested inside each other.
    const rule = {
      map: [{ var: 'rows' }, {
        if: [
          { '<': [0, { var: 'v' }, { '+': [{ var: 'v' }, { reduce: [{ var: 'w' }, { '+': [{ var: 'accumulator' }, { var: 'current' }] }, 0] }] }, 100] },
          { cat: [{ var: 'v' }, ':', { missing: ['v', 'w', 'zz'] }] },
          { '<=': [{ var: 'v' }, { var: 'v' }, { var: 'v' }] }
        ]
      }]
    }
    await parity(engine, rule, { rows: [{ v: 1, w: [1, 2] }, { v: 50, w: [60] }, { v: 0, w: [] }, { w: [1] }] })
  })
})

// A seeded generator of rules that are well typed, so that a difference between the interpreter and the compiled
// logic is always a bug.
describe('generated rules give the same answer interpreted and compiled', () => {
  function random (seed) {
    return () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
  }
  const numVars = ['n1', 'n2', 'n3', 'o.n', 'arr.1']
  const strVars = ['s1', 's2', 'o.s']

  function makeGenerators (rnd) {
    const pick = (list) => list[Math.floor(rnd() * list.length)]
    const int = (n) => Math.floor(rnd() * n)
    const makeData = () => {
      const d = {}
      for (const k of ['n1', 'n2', 'n3']) if (rnd() < 0.85) d[k] = rnd() < 0.1 ? null : pick([0, 1, -2, 3.5, 18, 100])
      for (const k of ['s1', 's2']) if (rnd() < 0.85) d[k] = rnd() < 0.1 ? null : pick(['', 'a', 'US', 'abc', 'zz'])
      d.o = rnd() < 0.8 ? { n: pick([1, 2, 3, null]), s: pick(['a', 'US', null]) } : null
      d.arr = rnd() < 0.85 ? Array.from({ length: int(5) }, () => pick([0, 1, 2, 5, 9])) : null
      d.flag = rnd() < 0.5
      d.objs = Array.from({ length: int(4) }, () => ({ p: pick([1, 5, 9]), q: pick([1, 2]) }))
      return d
    }
    const num = (d) => d <= 0 || rnd() < 0.35
      ? pick([() => ({ var: pick(numVars) }), () => ({ val: pick(['n1', 'n2']) }), () => ({ var: [pick(numVars), pick([0, 5])] }), () => pick([0, 1, 2, 5, 18, -1, 2.5])])()
      : pick([
        () => ({ [pick(['+', '-', '*'])]: [num(d - 1), num(d - 1)] }),
        () => ({ '+': [num(d - 1), num(d - 1), num(d - 1)] }),
        () => ({ if: [bool(d - 1), num(d - 1), num(d - 1)] }),
        () => ({ '??': [{ var: pick(numVars) }, num(d - 1)] }),
        () => ({ reduce: [{ var: 'arr' }, { '+': [{ var: 'accumulator' }, { var: 'current' }] }, 0] }),
        () => ({ reduce: [{ var: 'objs' }, { '+': [{ var: 'accumulator' }, { '*': [{ var: 'current.p' }, { var: 'current.q' }] }] }, 0] }),
        () => ({ max: [num(d - 1), num(d - 1)] })
      ])()
    const str = (d) => d <= 0 || rnd() < 0.4
      ? pick([() => ({ var: pick(strVars) }), () => pick(['', 'a', 'US', 'abc']), () => ({ var: [pick(strVars), 'dflt'] })])()
      : pick([
        () => ({ cat: Array.from({ length: 1 + int(3) }, () => rnd() < 0.5 ? str(d - 1) : num(d - 1)) }),
        () => ({ if: [bool(d - 1), str(d - 1), str(d - 1)] }),
        () => ({ '??': [{ var: pick(strVars) }, str(d - 1)] })
      ])()
    const bool = (d) => d <= 0 || rnd() < 0.2
      ? pick([() => ({ var: 'flag' }), () => true, () => false])()
      : pick([
        () => ({ [pick(['>', '<', '>=', '<=', '==', '!=', '===', '!=='])]: [num(d - 1), num(d - 1)] }),
        () => ({ [pick(['==', '!=', '===', '!=='])]: [str(d - 1), str(d - 1)] }),
        () => ({ [pick(['<', '<=', '>', '>='])]: [num(d - 1), num(d - 1), num(d - 1)] }),
        () => ({ [pick(['and', 'or'])]: Array.from({ length: 1 + int(3) }, () => bool(d - 1)) }),
        () => ({ [pick(['!', '!!'])]: pick([bool(d - 1), num(d - 1), str(d - 1)]) }),
        () => ({ in: [str(d - 1), pick([['US', 'CA'], ['a', 'abc', ''], ['x'], [], ['US', null]])] }),
        () => ({ in: [num(d - 1), pick([[1, 2, 3], [0, 18, null], [], Array.from({ length: 17 }, (_, i) => i)])] }),
        () => ({ in: ['b', str(d - 1)] }),
        () => ({ some: [{ var: 'arr' }, { '>': [{ var: '' }, num(0)] }] }),
        () => ({ all: [{ var: 'arr' }, { '>=': [{ var: '' }, 0] }] }),
        () => ({ none: [{ var: 'objs' }, { '>': [{ var: 'p' }, 8] }] }),
        () => ({ '!': { missing: Array.from({ length: int(4) }, () => pick(['n1', 's1', 'o.n', 'o.s', 'arr.0', 'nope', 'n2'])) } })
      ])()
    const arr = () => pick([
      () => ({ map: [{ var: 'arr' }, { '*': [{ var: '' }, num(0)] }] }),
      () => ({ map: [{ var: 'objs' }, { '+': [{ var: 'p' }, { var: 'q' }] }] }),
      () => ({ filter: [{ var: 'arr' }, { '>': [{ var: '' }, pick([0, 1, 3])] }] }),
      () => ({ filter: [{ var: 'objs' }, { '>': [{ var: 'p' }, num(0)] }] }),
      () => ({ missing: Array.from({ length: int(4) }, () => pick(['n1', 's1', 'o.n', 'o.s', 'arr.0', 'nope'])) }),
      () => ({ merge: [{ var: 'arr' }, [1], pick([2, 3])] }),
      () => ({ map: [{ var: 'arr' }, { map: [[1, 2], { '+': [{ var: '' }, { val: [[1], 'index'] }] }] }] })
    ])()
    const any = () => pick([() => bool(3), () => num(3), () => str(3), () => arr(), () => ({ if: [bool(2), arr(), str(2)] }), () => ({ try: [num(2), 0] })])()
    return { any, makeData }
  }

  for (const [name, create] of [
    ['sync', () => new LogicEngine(undefined, { disableInterpretedOptimization: true })],
    ['async', () => new AsyncLogicEngine(undefined, { disableInterpretedOptimization: true })]
  ]) {
    test(name, async () => {
      const engine = create()
      const { any, makeData } = makeGenerators(random(20240229))
      for (let i = 0; i < 3000; i++) {
        const rule = any()
        const data = makeData()
        await parity(engine, rule, data)
      }
    })
  }
})
