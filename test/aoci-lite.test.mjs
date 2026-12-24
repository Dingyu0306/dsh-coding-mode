import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRepoIndex } from '../lib/aoci-lite.js'
import { apply } from '../aoci-lite.js'

function sha(text) {
  return createHash('sha256').update(text).digest('hex')
}

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aoci-lite-test-'))
  mkdirSync(path.join(root, 'src'), { recursive: true })
  const a = path.join(root, 'src', 'a.ts')
  const b = path.join(root, 'src', 'b.md')
  const textA = [
    '/** 参数管理入口：配置要求与版本查询。 */',
    'export function listParams(model: string) {',
    '  return app.get("/api/params", () => model)',
    '}',
    'const label = "参数管理"',
    'export const refreshParams = async () => {}',
  ].join('\n')
  writeFileSync(a, textA)
  writeFileSync(b, '# 参数版本说明\n\n## 查询流程\n')
  return { root, a, b, textA }
}

test('builds structural records, then reuses them when nothing changed', () => {
  const f = fixture()
  try {
    const repo = createRepoIndex({ root: f.root })
    const first = repo.sync()
    assert.equal(first.changed, true)
    assert.equal(first.added, 2)
    const rec = repo.doc.files['src/a.ts']
    assert.ok(rec)
    assert.equal(rec.kind, 'ts')
    assert.equal(rec.exp[0][0], 'listParams')
    assert.ok(rec.sym.some(([n]) => n === 'refreshParams'))
    assert.ok(rec.http.some(([m, p]) => m === 'GET' && p === '/api/params'))
    assert.ok(rec.str.some(([s]) => s === '参数管理'))
    assert.ok(rec.tok.includes('listparams'))
    assert.ok(rec.doc.includes('参数管理入口'))

    const second = createRepoIndex({ root: f.root }).sync()
    assert.equal(second.changed, false)
    assert.equal(second.reused, 2)
    assert.equal(second.added, 0)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('syncs only changed inputs and notices deletions', () => {
  const f = fixture()
  try {
    const repo = createRepoIndex({ root: f.root })
    repo.sync()
    writeFileSync(f.a, readFileSync(f.a, 'utf8').replace('参数管理入口', '参数管理新入口') + '\n// changed')
    let s = repo.sync()
    assert.equal(s.changed, true)
    assert.equal(s.changedFiles, 1)
    assert.equal(s.reused, 1)
    assert.equal(s.added, 0)
    // lookup refreshes before searching, so the new wording is visible.
    assert.match(repo.lookup('参数管理新入口'), /a\.ts/)

    rmSync(f.b)
    s = repo.sync()
    assert.equal(s.removed, 1)
    assert.equal(repo.doc.files['src/b.md'], undefined)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('lookup ranks path, symbol, literal and markdown matches and shows line numbers', () => {
  const f = fixture()
  try {
    const repo = createRepoIndex({ root: f.root })
    const byLiteral = repo.lookup('参数管理')
    assert.match(byLiteral, /src\/a\.ts:\d+/)
    assert.match(byLiteral, /参数管理/)
    assert.match(repo.lookup('/api/params'), /GET \/api\/params@L3/)
    assert.match(repo.lookup('listParams'), /导出 listParams@L2/)
    assert.match(repo.lookup('a.ts'), /src\/a\.ts/)
    assert.match(repo.lookup('查询流程'), /src\/b\.md/)
    assert.match(repo.lookup('参数管理', { limit: 1 }), /显示 1/)
    assert.match(repo.lookup('不存在的词'), /没有匹配/)
    // The next lookup alone catches a source change; no separate refresh call.
    writeFileSync(path.join(f.root, 'src', 'c.ts'), 'export const autoRefresh = "自动刷新令牌"')
    assert.match(repo.lookup('自动刷新令牌'), /src\/c\.ts/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('reads only fresh semantic notes and hides them once the source changes', () => {
  const f = fixture()
  try {
    const root = f.root
    const baseline = {
      version: 1,
      files: {
        'src/a.ts': { sha256: sha(readFileSync(f.a, 'utf8')), role: 'index' },
      },
    }
    mkdirSync(path.join(root, '.aoci'), { recursive: true })
    writeFileSync(path.join(root, '.aoci', 'baseline.json'), JSON.stringify(baseline))
    writeFileSync(
      path.join(root, 'aoci.code.txt'),
      [
        '===/<repository>/src/===',
        'a.ts[TEST]: F:仅存在于新鲜笔记的独特词 | R:- | A:- | S:修改前必须读这条约束',
      ].join('\n'),
    )
    const repo = createRepoIndex({ root })
    assert.match(repo.lookup('独特词'), /笔记\(源码哈希一致\)/)
    assert.match(repo.lookup('独特词'), /修改前必须读这条约束/)

    writeFileSync(f.a, readFileSync(f.a, 'utf8') + '\n// one more line')
    const stale = repo.lookup('参数管理入口')
    assert.doesNotMatch(stale, /笔记\(源码哈希一致\)/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('plugin registers one small aoci tool whose execute path uses the index', async () => {
  const f = fixture()
  try {
    const registered = []
    const ctx = {
      logger: { warn() {} },
      effect(fn) { fn() },
      tools: { register(definition) { registered.push(definition); return () => {} } },
    }
    apply(ctx, { root: f.root })
    assert.equal(registered.length, 1)
    const tool = registered[0]
    assert.equal(tool.name, 'aoci')
    assert.deepEqual(tool.parameters.required, ['query'])
    assert.equal(tool.parameters.type, 'object')
    assert.equal(tool.parameters.properties.context.type, 'integer')
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.output.render, 'function')
    const text = await tool.execute({ query: '参数管理' }, { signal: new AbortController().signal })
    assert.match(text, /src\/a\.ts:\d+/)
    assert.equal(tool.output.render({}, text)[0].type, 'text')
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('a label on a menu line expands to its named view when direct hits are scarce', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aoci-lite-expand-'))
  try {
    mkdirSync(path.join(root, 'src', 'views'), { recursive: true })
    writeFileSync(
      path.join(root, 'src', 'menu.ts'),
      'export const item = menu("/manage-users", "用户管理")',
    )
    writeFileSync(
      path.join(root, 'src', 'views', 'ManageUsersView.vue'),
      '<script setup lang="ts">\ndefineOptions({ name: "ManageUsersView" })\n</script>\n',
    )
    const repo = createRepoIndex({ root })
    const text = repo.lookup('用户管理')
    assert.match(text, /menu\.ts/)
    assert.match(text, /相关 1/)
    assert.match(text, /ManageUsersView\.vue/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('token lookup finds method/variable uses, supports OR and optional context', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aoci-lite-token-'))
  try {
    writeFileSync(
      path.join(root, 'a.ts'),
      ['const alpha = 1', 'const beta = mysteryHelper(alpha)', 'export const onlyA = 1'].join('\n'),
    )
    writeFileSync(
      path.join(root, 'b.ts'),
      ['const gamma = 2', 'const delta = anotherHelper(gamma)', 'export const onlyB = 2'].join('\n'),
    )
    const repo = createRepoIndex({ root })
    const token = repo.lookup('mysteryHelper')
    assert.match(token, /a\.ts:/)
    assert.match(token, /代码: L2:/)
    assert.match(token, /mysteryHelper\(alpha\)/)

    const either = repo.lookup('mysteryHelper|anotherHelper')
    assert.match(either, /命中 2/)
    assert.match(either, /a\.ts/)
    assert.match(either, /b\.ts/)

    const context = repo.lookup('mysteryHelper', { context: 1 })
    assert.match(context, /> 2:/)
    assert.match(context, /1: const alpha = 1/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('multi-root scope searches the selected repository and budgets results across roots', async () => {
  const one = fixture()
  const two = fixture()
  try {
    writeFileSync(path.join(one.root, 'src', 'only1.ts'), 'export const alphaOnlySymbol = 1\n')
    writeFileSync(path.join(two.root, 'src', 'only2.ts'), 'export const betaOnlySymbol = 2\n')
    const registered = []
    const ctx = {
      logger: { warn() {} },
      effect(fn) { fn() },
      tools: { register(definition) { registered.push(definition); return () => {} } },
    }
    apply(ctx, {
      roots: [
        { id: '01', label: 'one', root: one.root },
        { id: '02', label: 'two', root: two.root },
      ],
    })
    const tool = registered[0]
    assert.deepEqual(tool.parameters.properties.scope.enum, ['all', '01', '02'])
    const exec = { signal: new AbortController().signal }
    const onlyOne = await tool.execute({ query: 'alphaOnlySymbol', scope: '01' }, exec)
    assert.match(onlyOne, /only1\.ts/)
    assert.doesNotMatch(onlyOne, /only2\.ts/)
    const all = await tool.execute({ query: '参数管理' }, exec)
    assert.match(all, /### one/)
    assert.match(all, /### two/)
    const budgeted = await tool.execute({ query: '参数管理', limit: 1 }, exec)
    assert.equal((budgeted.match(/^### /gm) ?? []).length, 1, 'total result budget stays one')
    await assert.rejects(() => tool.execute({ query: 'x', scope: '99' }, exec), /scope 只能是/)
  } finally {
    rmSync(one.root, { recursive: true, force: true })
    rmSync(two.root, { recursive: true, force: true })
  }
})
