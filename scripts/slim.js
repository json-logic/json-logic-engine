// The `/slim` build: the interpreter only, with no compiler, no optimizers, and so no `eval`.
//
// It is made from the same sources. The modules that compile rules are replaced by empty ones, and the parts of the
// operators that only those modules read are removed.
import { mkdir } from 'fs/promises'
import { gzipSync } from 'zlib'
import path from 'path'
import ts from 'typescript'

/** The names that the engines and operators import from modules which the slim build leaves out. */
const STUBS = {
  'compiler.js': ['build', 'buildAsync', 'buildString', 'processBuiltString', 'temporary', 'isDeepSync', 'isDeterministic'],
  'optimizer.js': ['optimize'],
  'async_optimizer.js': ['optimize']
}

/** Properties of operators that only the compiler and the optimizers read. */
const COMPILE_ONLY = ['compile', 'deterministic', 'optimizeUnary', 'returnsBoolean']

/**
 * Removes compile-time properties of operators, whether written in an object or assigned afterwards.
 * @param {string} code
 */
export function strip (code) {
  const source = ts.createSourceFile('methods.js', code, ts.ScriptTarget.Latest, true)
  const edits = []
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node)) {
      const name = node.name.getText()
      // `[Sync]` is kept when it is a boolean; as a function it answers a question that only the compiler asks.
      if (COMPILE_ONLY.includes(name) || (name === '[Sync]' && ts.isArrowFunction(node.initializer))) {
        const comma = /^\s*,/.exec(code.slice(node.end))
        edits.push([node.getStart(), node.end + (comma ? comma[0].length : 0), ''])
        return
      }
    }
    if (ts.isExpressionStatement(node) && ts.isBinaryExpression(node.expression)) {
      const { left, operatorToken } = node.expression
      if (operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(left) && COMPILE_ONLY.includes(left.name.text)) {
        // An empty statement, as this may be the whole body of a loop.
        edits.push([node.getStart(), node.end, ';'])
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  for (const [start, end, text] of edits.reverse()) code = code.slice(0, start) + text + code.slice(end)
  return code
}

/** Fails the build if something that slim exists to leave out has found its way in. */
async function verify (entry) {
  const result = await Bun.build({ entrypoints: [entry], minify: true })
  if (!result.success) throw new AggregateError(result.logs, 'The slim build cannot be bundled')
  const code = await result.outputs[0].text()
  if (/\beval\b|new Function|\.compile\b|compile:/.test(code)) throw new Error('The slim build contains compiler code')
  const size = gzipSync(code, { level: 9 }).length
  if (size > 7000) throw new Error(`The slim build has grown to ${size} bytes, gzipped`)
  console.log(`slim: ${code.length} bytes minified, ${size} gzipped`)
}

/**
 * @param {(file: string) => Promise<Set<string>>} modules Lists a module and everything that it imports.
 */
export async function buildSlim (modules) {
  const esm = 'dist/slim/esm'
  const cjs = 'dist/slim/cjs'
  // Only the syntax is converted. The types are checked against the real sources, when the declarations are made.
  const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 }

  for (const file of await modules('slim/index.js')) {
    const stub = STUBS[file]
    let code = stub ? stub.map(name => `export const ${name} = null\n`).join('') : await Bun.file(file).text()
    if (file === 'defaultMethods.js' || file === 'legacy.js') code = strip(code)
    for (const dir of [esm, cjs]) await mkdir(path.join(dir, path.dirname(file)), { recursive: true })
    await Bun.write(path.join(esm, file), code)
    await Bun.write(path.join(cjs, file), ts.transpileModule(code, { compilerOptions }).outputText)
  }
  await Bun.write(`${esm}/package.json`, '{ "type": "module", "sideEffects": false }\n')
  await Bun.write(`${cjs}/package.json`, '{ "type": "commonjs" }\n')

  await verify(`${esm}/slim/index.js`)
}
