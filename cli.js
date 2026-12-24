#!/usr/bin/env node
// One-command aoci-lite sync/query. The index is also refreshed automatically
// by the aoci tool; this CLI is the explicit one-click / inspection path.
import { createRepoIndex } from './lib/aoci-lite.js'

function argValue(argv, name) {
  const i = argv.indexOf(name)
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1]
  const eq = argv.find((x) => x.startsWith(name + '='))
  return eq ? eq.slice(name.length + 1) : undefined
}

const argv = process.argv.slice(2)
const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'sync'
const rest = cmd === 'sync' && argv[0] !== 'sync' ? argv : argv.slice(1)
const positionals = []
for (let i = 0; i < rest.length; i++) {
  const a = rest[i]
  if (a === '--root' || a === '--limit' || a === '--query' || a === '--context') { i++; continue }
  if (a.startsWith('--') || a === '-q') continue
  positionals.push(a)
}
const root = argValue(rest, '--root') || process.env.AOCI_LITE_ROOT || process.cwd()
const limit = Number(argValue(rest, '--limit') || 5)
const context = Number(argValue(rest, '--context') || 0)
const repo = createRepoIndex({ root })

if (cmd === 'sync') {
  const stats = repo.sync()
  if (argv.includes('--json')) console.log(JSON.stringify(stats, null, 2))
  else {
    console.log(stats.changed
      ? `aoci-lite 已编译：新增 ${stats.added}，改 ${stats.changedFiles}，删 ${stats.removed}，复用 ${stats.reused}，共 ${stats.files} 文件（${stats.ms}ms）`
      : `aoci-lite 已是最新：${stats.files} 文件（${stats.ms}ms）`)
  }
} else if (cmd === 'query') {
  const q = argValue(rest, '--query') ?? positionals.join(' ').trim()
  console.log(repo.lookup(q, { limit, context }))
} else if (cmd === '--help' || cmd === 'help') {
  console.log('用法：node cli.js sync [--root <仓库根>] [--json]')
  console.log('      node cli.js query "<词>" [--root <仓库根>] [--limit N] [--context N]')
} else {
  console.error(`未知命令：${cmd}`)
  process.exitCode = 2
}
