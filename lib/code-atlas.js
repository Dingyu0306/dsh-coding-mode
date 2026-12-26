// Code atlas: deterministic inventory + PI-written one-sentence descriptions.
// PI never decides what exists; every ID it must describe comes from this scan.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const SKIP = /(^|\/)(\.git|node_modules|build|dist|out|target|coverage|__pycache__|\.aoci|\.venv|venv|\.next|\.cache)(\/|$)/i
const EXTS = {
  cpp: 'cpp', cc: 'cpp', cxx: 'cpp', c: 'cpp', h: 'cpp', hpp: 'cpp', hh: 'cpp', inl: 'cpp',
  ts: 'js', tsx: 'js', js: 'js', jsx: 'js', mjs: 'js', cjs: 'js', vue: 'js',
  py: 'py', pyw: 'py', ps1: 'ps', psm1: 'ps', psd1: 'ps',
  rs: 'rs', go: 'go', java: 'java', cs: 'cs',
}

function toPosix(s) { return s.replaceAll('\\', '/') }
function lineStarts(text) {
  const out = [0]
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) out.push(i + 1)
  return out
}
function lineAt(starts, index) {
  let lo = 0; let hi = starts.length - 1
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (starts[mid] <= index) lo = mid + 1; else hi = mid - 1 }
  return hi + 1
}

function listFiles(root) {
  let raw = null
  try {
    raw = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch { raw = null }
  let rels
  if (raw !== null) rels = raw.split('\0').filter(Boolean).map(toPosix)
  else {
    rels = []
    const walk = (dir, prefix) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${e.name}` : e.name
        if (SKIP.test(`${rel}/`)) continue
        if (e.isDirectory()) walk(path.join(dir, e.name), rel)
        else if (e.isFile()) rels.push(rel)
      }
    }
    walk(root, '')
  }
  return [...new Set(rels)].filter((rel) => !SKIP.test(rel)).sort()
}

function isBinary(buf) { for (let i = 0; i < Math.min(buf.length, 8192); i += 1) if (buf[i] === 0) return true; return false }

// Keep every offset intact: comments and string contents become spaces, newlines remain.
function maskCode(text, lang) {
  const out = text.split('')
  const blank = (a, b) => { for (let k = a; k < b && k < out.length; k += 1) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ' }
  const hash = lang === 'py' || lang === 'ps'
  let i = 0
  while (i < text.length) {
    const c = text[i]; const d = text[i + 1]
    if (hash && c === '#') { let j = text.indexOf('\n', i + 1); if (j < 0) j = text.length; blank(i, j); i = j; continue }
    if (lang === 'ps' && c === '<' && d === '#') { let j = text.indexOf('#>', i + 2); j = j < 0 ? text.length : j + 2; blank(i, j); i = j; continue }
    if (lang !== 'py' && lang !== 'ps' && c === '/' && d === '/') { let j = text.indexOf('\n', i + 2); if (j < 0) j = text.length; blank(i, j); i = j; continue }
    if (lang !== 'py' && lang !== 'ps' && c === '/' && d === '*') { let j = text.indexOf('*/', i + 2); j = j < 0 ? text.length : j + 2; blank(i, j); i = j; continue }
    if (lang === 'py' && (text.startsWith('"""', i) || text.startsWith("'''", i))) {
      const q = text.slice(i, i + 3); let j = text.indexOf(q, i + 3); j = j < 0 ? text.length : j + 3; blank(i, j); i = j; continue
    }
    const quote = c === '"' || c === "'" || (lang === 'js' && c === '`')
    if (quote) {
      if (lang === 'rs' && c === "'") { i += 1; continue } // lifetime, not a string
      let j = i + 1
      while (j < text.length) { if (text[j] === '\\') { j += 2; continue } if (text[j] === c) { j += 1; break } if (text[j] === '\n' && c !== '`') break; j += 1 }
      blank(i, j); i = j; continue
    }
    i += 1
  }
  return out.join('')
}

function makeRecorder(lines, starts) {
  const functions = []; const variables = []; const seen = new Set()
  const context = (line, n = 14) => lines.slice(Math.max(0, line - 4), Math.min(lines.length, line - 1 + n)).join('\n').trim().slice(0, 1000)
  const add = (kind, name, line, signature) => {
    if (!name || /^(if|for|while|switch|catch|return|sizeof|alignof|decltype|static_assert|throw|new|delete|else|do|try|using|typedef|namespace|case|default|goto|break|continue|export|import|from|function|class|struct|enum|type|interface|const|let|var|def|async|await|yield|typeof|void)$/.test(name)) return
    const key = `${kind}:${line}:${name}`
    if (seen.has(key)) return
    seen.add(key); const rec = { name, line, signature: String(signature || name).replace(/\s+/g, ' ').trim().slice(0, 500), context: context(line) }
    ;(kind === 'function' ? functions : variables).push(rec)
  }
  return { functions, variables, add, lines, starts }
}

function extractJs(r, masked) {
  const re = /\b(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g
  let m
  while ((m = re.exec(masked))) { const line = lineAt(r.starts, m.index); r.add('function', m[1], line, r.lines[line - 1].slice(0, 300)) }
  const arrow = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s*)?(?:\([^)\n]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=>\n]+)?=>/g
  while ((m = arrow.exec(masked))) { const line = lineAt(r.starts, m.index); r.add('function', m[1], line, r.lines[line - 1].slice(0, 300)) }
  const fnExpr = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/g
  while ((m = fnExpr.exec(masked))) { const line = lineAt(r.starts, m.index); r.add('function', m[1], line, r.lines[line - 1].slice(0, 300)) }
  const method = /(?:^|\n)[ \t]*(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*\([^()\n]{0,300}\)\s*(?::[^{\n]+)?\s*\{/g
  while ((m = method.exec(masked))) { const line = lineAt(r.starts, m.index + m[0].length - 1); r.add('function', m[1], line, r.lines[line - 1].slice(0, 300)) }
  const names = new Set(r.functions.map((x) => `${x.line}:${x.name}`))
  const vars = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g
  while ((m = vars.exec(masked))) {
    const line = lineAt(r.starts, m.index); if (names.has(`${line}:${m[1]}`)) continue
    r.add('variable', m[1], line, r.lines[line - 1].trim().slice(0, 300))
  }
}

function extractCpp(r, masked) {
  const fn = /(?:^|\n)[ \t]*(?:template\s*<[^;\n]*>\s*\n?[ \t]*)?(?:[A-Za-z_~][\w:<>,*&\s\[\]]{0,180}?[ \t]+)?([~A-Za-z_][\w:~]*)\s*\([^(){};]{0,1000}\)\s*(?:const\b\s*)?(?:noexcept(?:\s*\([^)]*\))?\s*)?(?:override\b\s*)?(?:final\b\s*)?(?:->\s*[^;{}\n]+?\s*)?(?::[^{};]+?)?\s*\{/g
  let m
  while ((m = fn.exec(masked))) {
    const line = lineAt(r.starts, m.index + m[0].lastIndexOf(m[1]))
    r.add('function', m[1], line, r.lines[line - 1].trim().slice(0, 300))
  }
  const typeVar = /\b((?:(?:static|constexpr|const|volatile|extern|inline|thread_local|register|mutable|unsigned|signed|long|short|struct|class|enum|typename)\s+)*[A-Za-z_][\w:<>]*)\s*([*&]*)\s+([A-Za-z_]\w*)\s*(?=[=;,\[])/g
  while ((m = typeVar.exec(masked))) {
    if (/^(return|delete|new|throw|goto|case|if|else|for|while|do|switch|break|continue|using|typedef|namespace|template|operator)$/.test(m[1].split(/\s+/)[0])) continue
    if (m[0].includes('(')) continue
    const line = lineAt(r.starts, m.index + m[0].lastIndexOf(m[3]))
    r.add('variable', m[3], line, r.lines[line - 1].trim().slice(0, 300))
  }
}

function extractPython(r, masked) {
  let m
  const fn = /^[ \t]*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gm
  while ((m = fn.exec(masked))) { const line = lineAt(r.starts, m.index); r.add('function', m[1], line, r.lines[line - 1].trim().slice(0, 300)) }
  const assign = /^[ \t]*([A-Za-z_]\w*)\s*(?::[^=\n]+)?=(?!=)/gm
  while ((m = assign.exec(masked))) { const line = lineAt(r.starts, m.index); r.add('variable', m[1], line, r.lines[line - 1].trim().slice(0, 300)) }
  const attr = /^[ \t]*[A-Za-z_]\w*\.([A-Za-z_]\w*)\s*(?::[^=\n]+)?=(?!=)/gm
  while ((m = attr.exec(masked))) { const line = lineAt(r.starts, m.index); r.add('variable', m[1], line, r.lines[line - 1].trim().slice(0, 300)) }
}

function extractPowerShell(r, masked) {
  const fn = /^[ \t]*function\s+([A-Za-z_][\w-]*)/gim
  const vr = /\$([A-Za-z_]\w*)\s*=(?!=)/g
  let m
  while ((m = fn.exec(masked))) { const line = lineAt(r.starts, m.index); r.add('function', m[1], line, r.lines[line - 1].trim().slice(0, 300)) }
  while ((m = vr.exec(masked))) { const line = lineAt(r.starts, m.index); r.add('variable', m[1], line, r.lines[line - 1].trim().slice(0, 300)) }
}

function extractGeneric(r, masked) {
  let m
  const fn = /\b(?:pub\s+)?(?:async\s+)?(?:fn|func|function)\s+([A-Za-z_]\w*)\s*(?:<[^;{}\n]*>)?\s*\(/g
  while ((m = fn.exec(masked))) { const line = lineAt(r.starts, m.index); r.add('function', m[1], line, r.lines[line - 1].trim().slice(0, 300)) }
  const vr = /\b(?:let(?:\s+mut)?|var|const)\s+([A-Za-z_]\w*)/g
  while ((m = vr.exec(masked))) { const line = lineAt(r.starts, m.index); r.add('variable', m[1], line, r.lines[line - 1].trim().slice(0, 300)) }
}

/** Walk the repo and return the complete mechanical inventory. */
export function scanRepository(root, { maxFileBytes = 2 * 1024 * 1024, ignore = [] } = {}) {
  const ignored = new Set(ignore.map((p) => path.resolve(p)))
  const files = []
  for (const rel of listFiles(root)) {
    const abs = path.join(root, rel)
    if (ignored.has(path.resolve(abs))) continue
    let st
    try { st = fs.statSync(abs) } catch { continue }
    if (!st.isFile()) continue
    const lang = EXTS[path.extname(rel).slice(1).toLowerCase()] || 'other'
    const file = { path: rel, lang, bytes: st.size, lines: 0, binary: false, functions: [], variables: [] }
    if (st.size > maxFileBytes) { file.skipped = `>${maxFileBytes} bytes`; files.push(file); continue }
    let buf
    try { buf = fs.readFileSync(abs) } catch { files.push(file); continue }
    file.binary = isBinary(buf)
    if (file.binary) { files.push(file); continue }
    const text = buf.toString('utf8').replace(/^\uFEFF/, '')
    const lines = text.split(/\r?\n/); file.lines = lines.length
    file.sample = lines.slice(0, 40).join('\n').trim().slice(0, 1000)
    if (lang !== 'other' && lang !== 'md') {
      const starts = lineStarts(text); const masked = maskCode(text, lang); const r = makeRecorder(lines, starts)
      if (lang === 'cpp') extractCpp(r, masked)
      else if (lang === 'js') extractJs(r, masked)
      else if (lang === 'py') extractPython(r, masked)
      else if (lang === 'ps') extractPowerShell(r, masked)
      else extractGeneric(r, masked)
      file.functions = r.functions; file.variables = r.variables
    }
    files.push(file)
  }
  return files
}

export function defaultOutPath(root) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')
  return path.join(home, 'code-atlas', `${path.basename(path.resolve(root))}-${stamp}.md`)
}

export function flattenItems(files) {
  const out = []
  let seq = 0
  for (const file of files) {
    file._id = `file:${++seq}`
    out.push({ id: file._id, kind: 'file', name: file.path, file: file.path, line: 1, excerpt: file.binary ? `(binary, ${file.bytes} bytes)` : file.skipped ? `(skipped: ${file.skipped})` : `${file.lang} · ${file.lines} 行\n${file.sample || '(empty)'}` })
    for (const f of file.functions) {
      f._id = `fn:${++seq}`
      out.push({ id: f._id, kind: 'function', name: f.name, file: file.path, line: f.line, signature: f.signature, excerpt: f.context })
    }
    for (const v of file.variables) {
      v._id = `var:${++seq}`
      out.push({ id: v._id, kind: 'variable', name: v.name, file: file.path, line: v.line, signature: v.signature, excerpt: v.context })
    }
  }
  return out
}

export function buildAtlasPrompt(items) {
  const blocks = items.map((it) => {
    const title = it.kind === 'file' ? `文件 ${it.file}` : `${it.kind === 'function' ? '函数' : '变量'} ${it.name} · ${it.file}:${it.line}${it.signature ? ` · ${it.signature}` : ''}`
    return `[${it.id}] ${title}\n${it.excerpt.slice(0, 900)}`
  })
  return [
    '你是代码清点员。只读，不要改文件。',
    '下面每条是一个文件、函数或变量的编号及证据。请逐条写一句简洁中文说明：它是什么、干什么用、为谁服务。',
    '不要复述名字或签名，不要猜。信息不足就照可见证据写谨慎的一句。每条必须且只用一句话。',
    '只输出严格 JSON：{"items":[{"id":"file:1","description":"..."}]}。覆盖下面全部 id，每个 id 只能出现一次，不要附加解释。',
    '',
    ...blocks,
  ].join('\n\n')
}

export function parseDescriptions(text) {
  let s = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  let obj
  try { obj = JSON.parse(s) } catch {
    const a = s.indexOf('{'); const b = s.lastIndexOf('}')
    if (a < 0 || b <= a) throw new Error('PI 没有返回 JSON 描述对象')
    try { obj = JSON.parse(s.slice(a, b + 1)) } catch { throw new Error('PI 返回的 JSON 无法解析') }
  }
  if (Array.isArray(obj)) obj = { items: obj }
  if (obj && Array.isArray(obj.items)) {
    const map = new Map()
    for (const it of obj.items) if (it && typeof it.id === 'string' && typeof it.description === 'string') map.set(it.id, it.description.trim())
    return map
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const map = new Map()
    for (const [k, v] of Object.entries(obj)) if (typeof v === 'string') map.set(k, v.trim())
    return map
  }
  throw new Error('PI 返回的 JSON 形状不对（应为 {"items":[…]})')
}

function inline(s) { return String(s).replace(/\s+/g, ' ').trim().replaceAll('`', "'") }
function clip(s, n = 240) { const x = inline(s); return x.length > n ? `${x.slice(0, n - 1)}…` : x }
function escapeCell(s) { return inline(s).replaceAll('|', '\\|') }

export function renderAtlas(root, files, descriptions) {
  let nf = 0; let nfn = 0; let nv = 0
  for (const f of files) { nf += 1; nfn += f.functions.length; nv += f.variables.length }
  const out = [`# 代码清点：${path.basename(root)}`, '', `> 根目录：\`${root}\``, `> 机械盘点：**${nf} 个文件 · ${nfn} 个函数 · ${nv} 个变量**。每项说明由 PI 逐条撰写。`, '', '## 文件总览', '', '| 文件 | 语言 | 行数 | 说明 |', '|---|---|---:|---|']
  for (const f of files) out.push(`| [\`${escapeCell(f.path)}\`](#${f._id.replace(':', '-')}) | ${f.lang}${f.binary ? ' · binary' : ''} | ${f.lines} | ${escapeCell(descriptions.get(f._id) || '（缺说明）')} |`)
  for (const f of files) {
    out.push('', `<a id="${f._id.replace(':', '-')}"></a>`, '', `## \`${inline(f.path)}\``, '', `- 文件说明：${clip(descriptions.get(f._id) || '（缺说明）', 500)}`, `- ${f.lang}${f.binary ? ' · 二进制' : ''} · ${f.lines} 行 · ${f.bytes} 字节`)
    if (f.skipped) out.push(`- 未解析符号：${f.skipped}`)
    out.push('', '### 函数', '')
    if (!f.functions.length) out.push('（无）')
    for (const fn of f.functions) out.push(`- **L${fn.line} · \`${inline(fn.name)}\`** — \`${inline(fn.signature || fn.name)}\``, `  - ${clip(descriptions.get(fn._id) || '（缺说明）', 500)}`)
    out.push('', '### 变量', '')
    if (!f.variables.length) out.push('（无）')
    for (const v of f.variables) out.push(`- **L${v.line} · \`${inline(v.name)}\`** — \`${inline(v.signature || v.name)}\``, `  - ${clip(descriptions.get(v._id) || '（缺说明）', 500)}`)
  }
  out.push('', '---', `生成时间：${new Date().toISOString()}`, '')
  return out.join('\n')
}

export function makeBatches(items, maxChars = 14000) {
  const batches = []; let cur = []; let len = 0
  for (const it of items) {
    const n = JSON.stringify(it).length + 200
    if (cur.length && len + n > maxChars) { batches.push(cur); cur = []; len = 0 }
    cur.push(it); len += n
  }
  if (cur.length) batches.push(cur)
  return batches
}

/** Run the full pipeline with an injected PI asker. No exec here: unit tests use a fake. */
export async function runCodeAtlas({ root, out, ask, log = () => {}, signal, maxFileBytes = 2 * 1024 * 1024, batchChars = 14000 } = {}) {
  if (!root) throw new Error('root 必填')
  root = path.resolve(root)
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`root 不是目录：${root}`)
  out = path.resolve(out || defaultOutPath(root))
  if (path.extname(out).toLowerCase() !== '.md') throw new Error('out 必须是 .md 文件')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  log(`扫描文件与符号：${root}`)
  const files = scanRepository(root, { maxFileBytes, ignore: [out] })
  const items = flattenItems(files)
  const batches = makeBatches(items, batchChars)
  const descriptions = new Map()
  let done = 0
  for (const batch of batches) {
    if (signal?.aborted) throw new Error('code_atlas 已取消')
    let missing = []
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const prompt = buildAtlasPrompt(batch) + (attempt ? `\n\n上一次缺少或描述为空的 id：${missing.join(', ')}。请补齐，仍只输出完整 JSON。` : '')
      const reply = await ask(prompt)
      const got = parseDescriptions(reply)
      for (const it of batch) { const d = got.get(it.id); if (typeof d === 'string' && d.trim()) descriptions.set(it.id, d.trim()) }
      missing = batch.map((it) => it.id).filter((id) => !descriptions.has(id))
      if (!missing.length) break
    }
    if (missing.length) throw new Error(`PI 描述缺项（${missing.length}）：${missing.slice(0, 20).join(', ')}`)
    done += batch.length
    log(`PI 已描述 ${done}/${items.length} 项`)
  }
  const md = renderAtlas(root, files, descriptions)
  const tmp = `${out}.tmp-${process.pid}`
  fs.writeFileSync(tmp, md, 'utf8')
  fs.rmSync(out, { force: true }); fs.renameSync(tmp, out)
  const stats = { files: files.length, functions: files.reduce((n, f) => n + f.functions.length, 0), variables: files.reduce((n, f) => n + f.variables.length, 0), bytes: Buffer.byteLength(md), batches: batches.length }
  log(`已写出 ${out}（${stats.files} 文件 / ${stats.functions} 函数 / ${stats.variables} 变量，${stats.bytes} 字节）`)
  return { out, ...stats }
}

export { clip, inline, escapeCell }
