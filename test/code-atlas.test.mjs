import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../code-atlas.js'
import {
  scanRepository, flattenItems, renderAtlas, runCodeAtlas, parseDescriptions, buildAtlasPrompt,
} from '../lib/code-atlas.js'

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-atlas-'))
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.mkdirSync(path.join(root, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src/demo.cpp'), [
    'struct Point { int x; double y; };',
    'static int g_counter = 0;',
    'int Add(int a, int b) {',
    '    int sum = a + b;',
    '    return sum;',
    '}',
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(root, 'src/demo.ts'), [
    'export const cache = new Map()',
    'export function load(path) { let result = null; return result }',
    'const parse = (text) => text.trim()',
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(root, 'src/demo.py'), [
    'limit = 3',
    'def load_rows(path):',
    '    rows = []',
    '    total = 0',
    '    return rows',
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(root, 'README.md'), '# Fixture\n')
  fs.writeFileSync(path.join(root, 'assets/blob.bin'), Buffer.from([0, 1, 2, 3]))
  return root
}

test('scanRepository mechanically lists every file plus functions and variables', () => {
  const root = fixture()
  try {
    const files = scanRepository(root)
    assert.deepEqual(files.map((f) => f.path), ['README.md', 'assets/blob.bin', 'src/demo.cpp', 'src/demo.py', 'src/demo.ts'])
    const cpp = files.find((f) => f.path === 'src/demo.cpp')
    assert.ok(cpp.functions.some((f) => f.name === 'Add'), 'C++ function')
    assert.ok(cpp.variables.some((v) => v.name === 'g_counter'), 'C++ variable')
    const ts = files.find((f) => f.path === 'src/demo.ts')
    assert.ok(ts.functions.some((f) => f.name === 'load'))
    assert.ok(ts.functions.some((f) => f.name === 'parse'), 'arrow function binding is a function')
    assert.ok(ts.variables.some((v) => v.name === 'cache'))
    const py = files.find((f) => f.path === 'src/demo.py')
    assert.ok(py.functions.some((f) => f.name === 'load_rows'))
    assert.ok(py.variables.some((v) => v.name === 'limit'))
    assert.ok(py.variables.some((v) => v.name === 'total'))
    assert.equal(files.find((f) => f.path === 'assets/blob.bin').binary, true)
    const items = flattenItems(files)
    assert.equal(items.filter((i) => i.kind === 'file').length, 5)
    assert.ok(items.every((i) => /^(file|fn|var):\d+$/.test(i.id)))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('parseDescriptions accepts a fenced JSON reply and rejects missing JSON', () => {
  const got = parseDescriptions('```json\n{"items":[{"id":"fn:2","description":"计算两数之和。"}]}\n```')
  assert.equal(got.get('fn:2'), '计算两数之和。')
  assert.throws(() => parseDescriptions('not json'), /JSON/)
})

test('runCodeAtlas calls PI for all IDs, retries gaps, and writes one Markdown file', async () => {
  const root = fixture()
  const out = path.join(root, 'atlas.md')
  const items = flattenItems(scanRepository(root))
  const calls = []
  let omitted = false
  const ask = async (prompt) => {
    calls.push(prompt)
    const ids = [...prompt.matchAll(/^\[((?:file|fn|var):\d+)\]/gm)].map((m) => m[1])
    const items = ids.map((id) => ({ id, description: `这是 ${id} 的一句说明。` }))
    if (!omitted && ids.length > 1) { omitted = true; return JSON.stringify({ items: items.slice(1) }) }
    return JSON.stringify({ items })
  }
  try {
    const res = await runCodeAtlas({ root, out, ask, batchChars: 700 })
    assert.ok(calls.length >= 2, 'multiple PI batches, including retry')
    assert.ok(res.files >= 5)
    assert.ok(fs.existsSync(out))
    const md = fs.readFileSync(out, 'utf8')
    for (const it of items) assert.ok(md.includes(`这是 ${it.id} 的一句说明。`), `description for ${it.id}`)
    assert.match(md, /## `src\/demo\.cpp`/)
    assert.match(md, /L3 · `Add`/)
    assert.match(md, /### 变量/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('code_atlas is registered with required root and starts a dedicated background job', async () => {
  const definitions = []
  const jobs = []
  const ctx = {
    effect(fn) { fn() },
    tools: { register(def) { definitions.push(def); return () => {} } },
    jobs: { start(spec) { jobs.push(spec); return 'code-atlas-test' } },
  }
  apply(ctx)
  const tool = definitions.find((d) => d.name === 'code_atlas')
  assert.ok(tool)
  assert.deepEqual(tool.parameters.required, ['root'])
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['out', 'root'])
  const root = fixture()
  try {
    const value = await tool.execute({ root }, { agent: { id: 'session-x' }, callId: 'c1', rootCallId: 'c1' })
    assert.equal(value.jobId, 'code-atlas-test')
    assert.match(value.path, /code-atlas.*\.md$/)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].kind, 'code-atlas')
    assert.equal(jobs[0].owner, 'session-x')
    assert.equal(typeof jobs[0].run, 'function')
    await assert.rejects(() => tool.execute({}, {}), /root 必填/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('buildAtlasPrompt carries stable IDs for every inventory item', () => {
  const root = fixture()
  try {
    const items = flattenItems(scanRepository(root))
    const prompt = buildAtlasPrompt(items)
    for (const it of items) assert.ok(prompt.includes(`[${it.id}]`))
    assert.match(prompt, /必须且只用一句话/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
