import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { ESLint } from 'eslint'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'

// A module a webview bundle can reach is held to the page's engine by
// the floor block of this repository's lint. The block names its files
// by globs and follows no import, so two things could leave a page on
// code linted for the Homey's Node alone: a published entry the globs
// do not cover, and a floor file that takes a VALUE from a module
// outside the floor. Both are held here, on answers each tool owns: the
// manifest says what is published, the lint which files it floors,
// TypeScript which modules a file takes a value from. Every floor file
// is asked, so what a floored entry reaches in this repository is
// covered one edge at a time.

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

const SOURCES = 'src'

// A published entry is where a consumer takes this package from: each
// is on the floor or named here, so a subpath that joins the map and a
// glob that leaves the floor both ask the question again.
const NODE_ONLY_ENTRIES = ['.', './testing']

// The manifest publishes itself for the tooling that reads it: no
// module stands behind that entry.
const MANIFEST_ENTRY = './package.json'

const BUILT_MODULE = /^\.\/dist\/(?<module>.+)\.js$/v

// The floor block is the one place the family runs `es-x`: a file whose
// resolved config carries some of its rules is a floor file, and every
// floor file carries the same ones.
const FLOOR_RULES = 'es-x/'

// A package is its own repository's to floor, so only what Node
// resolves inside this one is followed: a relative path, and a `#`
// subpath import.
const OWN_SPECIFIER = /^[#.]/v

const isOwn = (specifier: string): boolean => OWN_SPECIFIER.test(specifier)

// One statement per way a module names another, read as
// `src/page/sample.ts`.
const SAMPLE = `
import './side-effect.ts'
import whole from './default.ts'
import { named } from '../named.ts'
import { type Kept } from './inline-type.ts'
import type { Erased } from './erased.ts'
import { packaged } from 'a-package'
export { again } from './re-export.ts'
export * from './star.ts'
export type { ErasedAgain } from './erased-re-export.ts'
export type * from './erased-star.ts'
export const load = async () => [import('./dynamic.ts'), import('#own')]
`

interface Edge {
  readonly from: string
  readonly to: string
}

interface Entry {
  readonly source: string
  readonly subpath: string
}

const eslint = new ESLint({ cwd: REPO_ROOT })

const readRepoFile = (file: string): string =>
  readFileSync(path.join(REPO_ROOT, file), 'utf8')

const sources = readdirSync(path.join(REPO_ROOT, SOURCES), {
  encoding: 'utf8',
  recursive: true,
})
  .filter((file) => file.endsWith('.ts'))
  .map((file) => path.posix.join(SOURCES, file))

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const isOn = (entry: unknown): boolean => {
  const severity: unknown = Array.isArray(entry) ? entry[0] : entry
  return severity !== 0 && severity !== 'off'
}

// The floor rules a file is linted with, as one string.
const getFloorRules = async (file: string): Promise<string> => {
  const config: unknown = await eslint.calculateConfigForFile(file)
  const rules = isRecord(config) && isRecord(config.rules) ? config.rules : {}
  return Object.entries(rules)
    .filter(([id, entry]) => id.startsWith(FLOOR_RULES) && isOn(entry))
    .map(([id]) => id)
    .toSorted((left, right) => left.localeCompare(right))
    .join(' ')
}

// Every floor file, with the floor rules it carries.
const getFloor = async (): Promise<Map<string, string>> => {
  const linted = await Promise.all(
    sources.map(async (file) => [file, await getFloorRules(file)] as const),
  )
  return new Map(linted.filter(([, rules]) => rules !== ''))
}

// The source a published module is built from: `./dist/temporal.js`
// is `src/temporal.ts`. A target that reads otherwise names no source,
// so its entry counts as off the floor.
const toSource = (target: unknown): string => {
  const built: unknown = isRecord(target) ? target.default : target
  const module =
    typeof built === 'string'
      ? BUILT_MODULE.exec(built)?.groups?.module
      : undefined
  return module === undefined ? '' : `${SOURCES}/${module}.ts`
}

const getEntries = (): Entry[] => {
  const manifest: unknown = JSON.parse(readRepoFile('package.json'))
  const published =
    isRecord(manifest) && isRecord(manifest.exports) ? manifest.exports : {}
  return Object.entries(published)
    .filter(([subpath]) => subpath !== MANIFEST_ENTRY)
    .map(([subpath, target]) => ({ source: toSource(target), subpath }))
}

// A declaration under `import type` or `export type` erases at emit and
// carries nothing. An inline `type` specifier does not erase its
// statement, which stays as an import of the module.
const isErased = (
  node: ts.ExportDeclaration | ts.ImportDeclaration,
): boolean =>
  ts.isExportDeclaration(node)
    ? node.isTypeOnly
    : node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword

// The module a node takes a value from, when it takes one: an import, a
// re-export or a dynamic import.
const getValueSource = (node: ts.Node): ts.Expression | undefined => {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return isErased(node) ? undefined : node.moduleSpecifier
  }
  return ts.isCallExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ImportKeyword
    ? node.arguments.at(0)
    : undefined
}

// The modules of this repository a file takes a value from. A relative
// path is joined as it is written, the family spelling the `.ts`
// extension out; nothing here resolves a `#` import, so no floor holds
// one.
const toEdges = (file: string, text: string): Edge[] => {
  const edges: Edge[] = []
  const visit = (node: ts.Node): void => {
    const source = getValueSource(node)
    if (
      source !== undefined &&
      ts.isStringLiteralLike(source) &&
      isOwn(source.text)
    ) {
      edges.push({
        from: file,
        to: path.posix.join(path.posix.dirname(file), source.text),
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest))
  return edges
}

describe.concurrent('webview floor', () => {
  // Guards the guard: a reader that misses a way to take a value would
  // let it through unseen.
  it('reads the modules of this repository a file takes a value from', () => {
    expect(
      toEdges('src/page/sample.ts', SAMPLE).map(({ to }) => to),
    ).toStrictEqual([
      'src/page/side-effect.ts',
      'src/page/default.ts',
      'src/named.ts',
      'src/page/inline-type.ts',
      'src/page/re-export.ts',
      'src/page/star.ts',
      'src/page/dynamic.ts',
      'src/page/#own',
    ])
  })

  it('finds one floor', { timeout: 60_000 }, async () => {
    const floor = await getFloor()
    const rules = new Set(floor.values())

    expect(rules.size).toBe(1)
  })

  it(
    'floors every published entry but the node-only ones',
    { timeout: 60_000 },
    async () => {
      const floor = await getFloor()

      expect(
        getEntries()
          .filter(({ source }) => !floor.has(source))
          .map(({ subpath }) => subpath),
      ).toStrictEqual(NODE_ONLY_ENTRIES)
    },
  )

  it(
    'holds a floor file to the floor files it takes a value from',
    { timeout: 60_000 },
    async () => {
      const floor = await getFloor()

      expect(
        sources
          .flatMap((file) => toEdges(file, readRepoFile(file)))
          .filter(({ from, to }) => floor.has(from) && !floor.has(to))
          .map(({ from, to }) => `${from} takes a value from ${to}`),
      ).toStrictEqual([])
    },
  )
})
