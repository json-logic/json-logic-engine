// Builds the published package: `bun run build`.
//
// ES modules are published one file per module, as they are written, so that bundlers can leave out the modules that
// are not used. CommonJS is converted by `tsc`, because Bun's output cannot run on the older versions of Node that
// are supported.
import { $, Glob, Transpiler } from 'bun'
import { cp, mkdir, rm } from 'fs/promises'
import path from 'path'
import { buildSlim } from './slim.js'

const root = path.resolve(import.meta.dir, '..')
process.chdir(root)

await rm('dist', { recursive: true, force: true })
// Left in place, these would be read in place of the sources.
for (const pattern of ['*.d.ts', 'utilities/*.d.ts', 'slim/*.d.ts']) {
  for (const file of new Glob(pattern).scanSync('.')) await rm(file)
}

/** The entry point, and every module that it imports, directly or not. */
async function modules (file, found = new Set()) {
  if (found.has(file)) return found
  found.add(file)
  const imports = new Transpiler({ loader: 'js' }).scanImports(await Bun.file(file).text())
  for (const { path: from } of imports) await modules(path.join(path.dirname(file), from), found)
  return found
}

for (const file of await modules('index.js')) {
  await mkdir(path.join('dist/esm', path.dirname(file)), { recursive: true })
  await cp(file, path.join('dist/esm', file))
}

await $`tsc index.js --allowJs --module commonjs --target ES2019 --outDir dist/cjs --moduleResolution node`

await buildSlim(modules)

// Bundlers read the nearest package.json, so `sideEffects` has to be repeated here.
await Bun.write('dist/esm/package.json', '{ "type": "module", "sideEffects": false }\n')
await Bun.write('dist/cjs/package.json', '{ "type": "commonjs" }\n')

await $`tsc index.js slim/index.js --declaration --allowJs --emitDeclarationOnly --target ESNext --moduleResolution node`
