// Coding-mode-only tool: full mechanical inventory, PI-written one-liners, one Markdown file.

import fs from 'node:fs'
import path from 'node:path'
import { runCodeAtlas, defaultOutPath } from './lib/code-atlas.js'
import { askPi, DEFAULT_MODEL } from './lib/code-atlas-pi.js'

export const name = 'code-atlas'
export const inject = ['tools', 'jobs']

function append(job, text, channel = 'log') {
  try { job.append(text.endsWith('\n') ? text : `${text}\n`, { channel }) } catch { /* torn down */ }
}

export function apply(ctx, config = {}) {
  const tool = {
    name: 'code_atlas',
    description:
      '全库清点：机械列全一个仓库的所有文件、函数、变量，让只读 PI 给每一项写一句中文说明，最后输出一个 Markdown 文件。' +
      'root 必填：项目根目录；out 可选（默认写到 ~/.dsh/code-atlas/<仓库>-<时间>.md）。后台 job 执行；完成后 job result 是 md 路径。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        root: { type: 'string', description: '要清点的项目根目录（绝对路径最稳）。' },
        out: { type: 'string', description: '可选：输出 .md 路径；默认 ~/.dsh/code-atlas/ 下。' },
      },
      required: ['root'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { path: { type: 'string' }, jobId: { type: 'string' } },
      },
      render: (_args, v) => [{ type: 'text', text: `已启动 code_atlas（job ${v.jobId}）；完成后输出：${v.path}` }],
    },
    async execute(args, exec) {
      const rawRoot = typeof args?.root === 'string' ? args.root.trim() : ''
      if (!rawRoot) throw new Error('code_atlas: root 必填（要清点的项目根目录）')
      const root = path.resolve(rawRoot)
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`code_atlas: root 不是目录：${root}`)
      const out = args?.out ? (path.isAbsolute(args.out) ? args.out : path.resolve(root, args.out)) : defaultOutPath(root)
      if (path.extname(out).toLowerCase() !== '.md') throw new Error('code_atlas: out 必须是 .md 文件')

      const controller = new AbortController()
      let cancelReason
      const spec = {
        kind: 'code-atlas',
        label: `code_atlas ${path.basename(root)}`,
        description: `全库清点：${root}`,
        ...(exec?.agent?.id ? { owner: exec.agent.id } : {}),
        ...(exec?.callId ? { toolCall: { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId } } : {}),
        run(job) {
          const log = (line) => append(job, String(line))
          const done = runCodeAtlas({
            root, out, signal: controller.signal, log,
            batchChars: config.batchChars,
            maxFileBytes: config.maxFileBytes,
            ask: (prompt) => askPi(prompt, {
              cwd: root,
              model: config.model || DEFAULT_MODEL,
              script: config.piAskScript,
              timeoutMs: config.timeoutMs,
              signal: controller.signal,
            }),
          }).then((result) => {
            const detail = `code_atlas 完成：${result.files} 文件 / ${result.functions} 函数 / ${result.variables} 变量 → ${result.out}`
            try { job.updateProgress(detail) } catch {}
            append(job, detail)
            return { status: 'completed', exitCode: 0, detail, result: result.out }
          }, (error) => {
            if (controller.signal.aborted) return { status: 'killed', detail: cancelReason || '已取消' }
            const detail = `code_atlas 失败：${error?.message ?? error}`
            append(job, detail, 'stderr')
            return { status: 'failed', detail }
          })
          return { done, cancel(reason) { cancelReason = reason; if (!controller.signal.aborted) controller.abort() } }
        },
      }
      const jobId = ctx.jobs.start(spec)
      return { path: out, jobId }
    },
  }
  ctx.effect(() => ctx.tools.register(tool), 'code-atlas: full inventory + PI descriptions')
}
