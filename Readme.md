# JSON Logic Engine

[![JavaScript Style Guide](https://cdn.rawgit.com/standard/standard/master/badge.svg)](https://github.com/standard/standard)

[![npm version](https://badge.fury.io/js/json-logic-engine.svg)](https://badge.fury.io/js/json-logic-engine) [![Coverage Status](https://coveralls.io/repos/github/TotalTechGeek/json-logic-engine/badge.svg?branch=master)](https://coveralls.io/github/TotalTechGeek/json-logic-engine?branch=master) [![Build Status](https://travis-ci.com/TotalTechGeek/json-logic-engine.svg?branch=master)](https://travis-ci.com/TotalTechGeek/json-logic-engine)


![Logo](https://raw.githubusercontent.com/gist/TotalTechGeek/22d699b6d7cb0f7fa1c37fdb0c427e60/raw/63bd743ce7720b7337ac30ae09cbb1b8e12f3a5b/json-logic-engine.svg)


### Fast, Powerful, and Persistable Logic

Have you ever needed the ability to write a custom set of logic or set of rules for a particular customer? Or needed to be able to configure a piece of logic on the fly? 
 
JSON Logic might be your solution! Designed with a lisp-like syntax, JSON Logic makes it easy to write safe instructions that can be persisted into a database, and shared between the front-end and back-end.

Check out our [Documentation Here](https://json-logic.github.io/json-logic-engine/).

---

## Why json-logic-engine?

This library was built as a more modern, performant, and feature-rich alternative to [`json-logic-js`](https://github.com/jwadhams/json-logic-js). Here's why you might choose it:

### Performance

- **Optimized Interpreter**: Uses closures to achieve ~5x faster evaluation on average
- **Logic Compilation**: Compile your rules for 12.5-20x performance improvements in hot paths
- **Deterministic Evaluation**: Prevents redundant re-computation of deterministic logic

### Features

- **Async Support**: First-class support for asynchronous logic evaluation
- **Custom Control Structures**: Define your own operators with lazy or eager evaluation semantics
- **Scope Traversal**: Handlebars-style `../../` traversal for accessing outer context in iterators
- **Error Handling**: Try/throw support with stricter error handling
- **Extended Proposals**: Implements additional JSON Logic specification proposals

### Modern JavaScript

- **Proper ESM & CJS Support**: Dual-build package with proper ES Modules and CommonJS support
- Unlike json-logic-js which uses a non-standard module format (neither proper CJS nor UMD), this library works seamlessly with modern bundlers and Node.js

### Security

- Better safeguards when evaluating rules from untrusted sources (see [Limits](#limits-for-untrusted-rules))

---

## Quick start

```bash
npm install json-logic-engine
```

A rule is JSON. Each object is an instruction: its key is the operator, and its value holds the arguments.

```js
import { LogicEngine } from 'json-logic-engine'

const engine = new LogicEngine()

engine.run({ '+': [1, 2, 3, 4, 5] }) // => 15
```

Use `run` to evaluate a rule directly. If you'll evaluate it many times, `build` compiles it into a function:

```js
const canCheckout = engine.build({
  and: [
    { '>=': [{ val: 'age' }, 18] },
    { '>': [{ val: ['cart', 'total'] }, 0] }
  ]
})

canCheckout({ age: 30, cart: { total: 42 } }) // => true
canCheckout({ age: 16, cart: { total: 42 } }) // => false
```

## Examples

### Reading data

`val` reads from the data you pass in. Give it a list of keys to go deeper.

```js
const data = { user: { name: 'Ada', roles: ['admin', 'author'] } }

engine.run({ val: ['user', 'name'] }, data) // => "Ada"
engine.run({ val: ['user', 'roles', 0] }, data) // => "admin"
engine.run({ in: ['author', { val: ['user', 'roles'] }] }, data) // => true
```

`var`, with dot-separated paths such as `{ "var": "user.name" }`, works too.

### Fallbacks and errors

```js
engine.run({ '??': [{ val: 'nickname' }, { val: 'name' }, 'friend'] }, { name: 'Grace' }) // => "Grace"

engine.run({ try: [{ '/': [{ val: 'total' }, { val: 'count' }] }, 0] }, { total: 10, count: 0 }) // => 0
```

### Branching

`if` takes pairs of conditions and results, followed by a default.

```js
const size = engine.build({
  if: [
    { '<': [{ val: 'weight' }, 1] }, 'letter',
    { '<': [{ val: 'weight' }, 20] }, 'parcel',
    'freight'
  ]
})

size({ weight: 0.2 }) // => "letter"
size({ weight: 7 }) // => "parcel"
size({ weight: 80 }) // => "freight"
```

### Working with lists

Inside `map`, `filter` and the other iterators, `val` reads from the current item. An empty path is the item itself.

```js
const order = {
  items: [
    { name: 'pen', price: 2, qty: 10 },
    { name: 'desk', price: 150, qty: 1 }
  ]
}

engine.run({ map: [{ val: 'items' }, { '*': [{ val: 'price' }, { val: 'qty' }] }] }, order) // => [20, 150]
engine.run({ filter: [[1, 2, 3, 4], { '>': [{ val: [] }, 2] }] }) // => [3, 4]
engine.run({ some: [{ val: 'items' }, { '>': [{ val: 'price' }, 100] }] }, order) // => true
```

`reduce` provides `accumulator` and `current`:

```js
engine.run({
  reduce: [
    { val: 'items' },
    { '+': [{ val: 'accumulator' }, { val: ['current', 'qty'] }] },
    0
  ]
}, order) // => 11
```

### Reaching outer data

Inside an iterator, start the path with `[n]` to climb out `n` levels.

```js
engine.run({
  map: [
    { val: 'prices' },
    { '*': [{ val: [] }, { val: [[2], 'taxRate'] }] }
  ]
}, { prices: [10, 20], taxRate: 1.5 }) // => [15, 30]
```

### Your own operators

```js
engine.addMethod('greet', ([name]) => `Hello, ${name}!`, { deterministic: true })

engine.run({ greet: [{ val: 'name' }] }, { name: 'Linus' }) // => "Hello, Linus!"
```

`deterministic` says that the same arguments always give the same answer, so it can be worked out ahead of time.

### Async operators

```js
import { AsyncLogicEngine } from 'json-logic-engine'

const asyncEngine = new AsyncLogicEngine()
const users = { 7: { plan: 'pro' } }

asyncEngine.addMethod('findUser', async ([id]) => users[id], { async: true })

const isPro = await asyncEngine.build({
  '===': [{ pipe: [{ findUser: [{ val: 'id' }] }, { val: 'plan' }] }, 'pro']
})

await isPro({ id: 7 }) // => true
```

---

## Limits for untrusted rules

Letting your users write rules? Every evaluation has a budget of loop steps, so runaway loops stop themselves. The default is generous, and you can set your own.

```js
const engine = new LogicEngine(undefined, { maxIterations: 100000 })
```

| Option | Default | What it limits |
|---|---|---|
| `maxIterations` | `1000000` | Total loop steps in one evaluation, nested loops included, long `cat` results, long lists, long strings and large objects that `map`, `pipe` or `eachKey` return, and long lists and strings handled by comparisons, arithmetic, `max`, `min`, `in`, `merge`, `cat`, `substr` and `missing` |
| `maxArrayLength` | `32768` | The size of any list that is looped over or merged |
| `maxStringLength` | `4194304` | The size of any string built with `cat`, or compared with another long string |
| `maxDepth` | `0` | How deeply a `reduce` accumulator can nest. The results of `map` and `pipe` can nest one level further |
| `maxRuleDepth` | `500` | How deeply the rule's JSON can be nested, counting objects and lists |

Set any limit to `Infinity` to turn it off. No object written into a rule, or built by `eachKey`, can have more than 1,000 keys.

---

## The slim build

Shipping to the browser? `json-logic-engine/slim` is less than half the size, and never uses `eval`, so it's happy under a strict Content Security Policy.

```js
import { LogicEngine } from 'json-logic-engine/slim'

const engine = new LogicEngine()

engine.run({ '>': [{ val: 'age' }, 18] }, { age: 21 }) // => true
```

Same rules, same API, about 5 kB minified and gzipped. It interprets rather than compiles, so reach for the main package when speed matters most.

---

## Migrating from json-logic-js

This library is designed as a drop-in replacement for `json-logic-js`. Most existing rules should work without modification, while giving you access to all the performance and feature improvements mentioned above.
