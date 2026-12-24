// Preset-scoped on-demand lookup for the coding preset's repository index.
// It exposes one small tool; the old AOCI MCP is no longer part of the preset.
import { createRepoIndex } from './lib/aoci-lite.js'

export const name = 'aoci-lite'
export const inject = ['tools']

function normalizeRoots(config) {
  if (Array.isArray(config?.roots)) {
    return config.roots
      .filter((item) => item && typeof item.root === 'string' && item.root.trim() !== '')
      .map((item, i) => ({
        id: String(item.id ?? item.label ?? i + 1).trim(),
        label: String(item.label ?? item.id ?? item.root).trim(),
        root: item.root,
      }))
      .filter((item) => item.id !== '')
  }
  return typeof config?.root === 'string' && config.root.trim() !== ''
    ? [{ id: 'all', label: 'repo', root: config.root }]
    : []
}

export function apply(ctx, config = {}) {
  const roots = normalizeRoots(config)
  const ids = new Set()
  const duplicate = roots.some((item) => ids.has(item.id) || !ids.add(item.id))
  if (roots.length === 0 || duplicate) {
    ctx.logger?.warn?.('aoci-lite: config.root or unique config.roots is required; tool not registered')
    return
  }
  const repos = roots.map((item) => ({ ...item, repo: createRepoIndex({ root: item.root }) }))
  const multiple = roots.length > 1

  const tool = {
    name: 'aoci',
    description:
      '查当前仓库代码结构与仍有效的旧语义笔记。query 写路径、符号或功能词；空格=AND，a|b=OR。' +
      '返回路径/行号、代码行，读全文用 read。每次查询自动增量更新索引。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
        },
        ...(multiple ? {
          scope: {
            type: 'string',
            enum: ['all', ...roots.map((item) => item.id)],
            description: `仓库：${roots.map((item) => `${item.id}=${item.label}`).join('；')}；缺省 all。`,
          },
        } : {}),
        limit: {
          type: 'integer',
          description: multiple ? '合计最多返回几条，默认 5，最多 12。' : '最多返回几条，默认 5，最多 12。',
        },
        context: {
          type: 'integer',
        },
      },
      required: ['query'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    async execute(args, exec) {
      if (exec?.signal?.aborted) throw new Error('aoci lookup aborted')
      const wanted = args.scope === undefined || args.scope === '' ? 'all' : String(args.scope)
      const chosen = wanted === 'all' ? repos : repos.filter((item) => item.id === wanted)
      if (chosen.length === 0) throw new Error(`aoci: scope 只能是 all/${roots.map((item) => item.id).join('/')}`)
      const rawLimit = Number.isFinite(Number(args.limit)) && Number(args.limit) > 0
        ? Math.min(12, Math.max(1, Math.trunc(Number(args.limit))))
        : 5
      if (chosen.length === 1) {
        return chosen[0].repo.lookup(args.query, { limit: rawLimit, context: args.context })
      }
      // Split the requested result budget across roots; never return 3 × limit.
      const base = Math.floor(rawLimit / chosen.length)
      const extra = rawLimit % chosen.length
      const parts = chosen.map((item, i) => ({
        item,
        share: base + (i < extra ? 1 : 0),
      })).filter(({ share }) => share > 0).map(({ item, share }) => (
        `### ${item.label}\n${item.repo.lookup(args.query, { limit: share, context: args.context })}`
      ))
      return parts.join('\n\n')
    },
  }

  ctx.effect(() => ctx.tools.register(tool), 'aoci-lite: aoci lookup tool')
}
