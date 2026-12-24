// aoci-lite: an incrementally compiled, local source index for on-demand lookup.
//
// The compiler deliberately keeps only structural, deterministic facts:
// paths, declarations, HTTP call sites, imports, comments and literal labels.
// Existing AOCI semantic notes are not copied into this index. They are read
// only while their recorded source hash still matches, and labelled as notes.

import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

export const LITE_INDEX_VERSION = 1
const EXTRACTOR_VERSION = 6
const DEFAULT_LIMIT = 5
const MAX_LIMIT = 12
const MAX_CONTEXT = 3
const INDEX_REL = '.aoci/lite-index.json'
const NOTE_FILE = 'aoci.code.txt'
const BASELINE_FILE = '.aoci/baseline.json'

const SOURCE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue',
  '.rs', '.json', '.md', '.markdown', '.sql', '.ps1', '.psm1', '.sh', '.bash',
  '.html', '.css', '.scss', '.toml', '.yml', '.yaml', '.xml',
  '.py', '.c', '.cc', '.cpp', '.h', '.hpp',
])

const SKIP_PATH = /(^|\/)(node_modules|\.git|\.aoci|dist|build|target|coverage|__pycache__|\.venv|venv|\.next|\.output)(\/|$)/i
const LOCK_FILE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|Cargo\.lock|yarn\.lock)$/i
const MAX_FILE_BYTES = 1_500_000

const CJK = /[\u3400-\u9fff]/
const STOP_STRINGS = new Set([
  'true', 'false', 'null', 'undefined', 'any', 'unknown', 'never', 'void',
  'string', 'number', 'boolean', 'object', 'function', 'this', 'async', 'await',
  'return', 'const', 'let', 'var', 'export', 'import', 'default',
])

function posix(p) {
  return String(p).replace(/\\/g, '/')
}

function normalizeRel(p) {
  return posix(p).replace(/^\.\//, '')
}

function lineStartsOf(text) {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

function lineAt(starts, offset) {
  let lo = 0
  let hi = starts.length
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1
    if (starts[mid] <= offset) lo = mid
    else hi = mid
  }
  return lo + 1
}

function clip(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (s.length <= max) return s
  return s.slice(0, Math.max(1, max - 1)) + '…'
}

function uniqueBy(arr, keyFn = (x) => x) {
  const seen = new Set()
  const out = []
  for (const item of arr) {
    const k = keyFn(item)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(item)
  }
  return out
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function listSourceFiles(root) {
  let raw
  try {
    raw = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      encoding: 'utf8',
      maxBuffer: 128 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    raw = null
  }

  let candidates = []
  if (raw !== null) {
    candidates = raw.split('\0').filter(Boolean).map(normalizeRel)
  } else {
    const walk = (dir, prefix) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name
        if (ent.isDirectory()) {
          if (!SKIP_PATH.test(`${rel}/`)) walk(path.join(dir, ent.name), rel)
        } else if (ent.isFile()) candidates.push(rel)
      }
    }
    walk(root, '')
  }

  const out = []
  for (const rel of new Set(candidates)) {
    if (SKIP_PATH.test(rel) || LOCK_FILE.test(rel)) continue
    if (rel.endsWith('.min.js') || rel.endsWith('.min.css')) continue
    if (!SOURCE_EXTS.has(path.extname(rel).toLowerCase())) continue
    try {
      const st = statSync(path.join(root, rel))
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue
    } catch {
      continue
    }
    out.push(rel)
  }
  out.sort()
  return out
}

// Lexical scan: string literals and comments only, with their byte offsets.
function scanLexical(text, lang) {
  const strings = []
  const comments = []
  const quotes = lang === 'rs' || lang === 'json' ? '"' : lang === 'sql' ? "'\"" : `'"` + '`'
  const n = text.length
  let i = 0
  while (i < n) {
    const c = text[i]
    const d = text[i + 1]
    if (c === '/' && d === '/') {
      const nl = text.indexOf('\n', i + 2)
      const j = nl < 0 ? n : nl
      comments.push({ s: text.slice(i + 2, j), pos: i })
      i = j
      continue
    }
    if (c === '/' && d === '*') {
      const j0 = text.indexOf('*/', i + 2)
      const j = j0 < 0 ? n : j0
      comments.push({ s: text.slice(i + 2, j), pos: i })
      i = j0 < 0 ? n : j0 + 2
      continue
    }
    if (lang === 'sql' && c === '-' && d === '-') {
      const nl = text.indexOf('\n', i + 2)
      const j = nl < 0 ? n : nl
      comments.push({ s: text.slice(i + 2, j), pos: i })
      i = j
      continue
    }
    if (lang === 'ps1' && c === '<' && d === '#') {
      const j0 = text.indexOf('#>', i + 2)
      const j = j0 < 0 ? n : j0
      comments.push({ s: text.slice(i + 2, j), pos: i })
      i = j0 < 0 ? n : j0 + 2
      continue
    }
    if (lang === 'ps1' && c === '#') {
      const nl = text.indexOf('\n', i + 1)
      const j = nl < 0 ? n : nl
      comments.push({ s: text.slice(i + 1, j), pos: i })
      i = j
      continue
    }
    if ((lang === 'js' || lang === 'vue') && c === '<' && text.startsWith('<!--', i)) {
      const j0 = text.indexOf('-->', i + 4)
      const j = j0 < 0 ? n : j0
      comments.push({ s: text.slice(i + 4, j), pos: i })
      i = j0 < 0 ? n : j0 + 3
      continue
    }
    if (quotes.includes(c)) {
      let j = i + 1
      while (j < n) {
        if (text[j] === '\\') { j += 2; continue }
        if (text[j] === c) break
        j++
      }
      if (j >= n) break
      strings.push({ s: text.slice(i + 1, j), pos: i })
      i = j + 1
      continue
    }
    i++
  }
  return { strings, comments }
}

function keepString(s) {
  if (typeof s !== 'string') return false
  if (s.length < 2 || s.length > 400) return false
  if (STOP_STRINGS.has(s.toLowerCase())) return false
  if (!/[A-Za-z\u3400-\u9fff]/.test(s)) return false
  if (/^[#.@$%^&*()[\]{}<>|\\/:=\-+?!,;'"`~_ ]+$/.test(s)) return false
  return true
}

function commonLexical(text, starts, lang) {
  const { strings, comments } = scanLexical(text, lang)
  const strMap = new Map()
  for (const x of strings) {
    // Multi-line template literals (SQL is the common case) are collapsed so
    // identifiers inside them remain searchable.
    const s = x.s.replace(/\s+/g, ' ').trim()
    if (!keepString(s) || strMap.has(s)) continue
    if (strMap.size >= 260) break
    strMap.set(s, lineAt(starts, x.pos))
  }
  const cmtMap = new Map()
  for (const x of comments) {
    const s = x.s.replace(/\s+/g, ' ').trim()
    if (s.length < 3) continue
    if (/^(@ts-|eslint|prettier-ignore|oxlint|#\s*pragma|#region|#endregion)/i.test(s)) continue
    if (cmtMap.has(s)) continue
    if (cmtMap.size >= 60) break
    cmtMap.set(s, lineAt(starts, x.pos))
  }
  return {
    str: [...strMap].map(([s, line]) => [s, line]),
    cmt: [...cmtMap].map(([s, line]) => [s, line]),
  }
}

function addDecl(list, seen, name, line) {
  if (!name || seen.has(name)) return
  seen.add(name)
  list.push([name, line])
}

function jsDecls(text, starts) {
  const exp = []
  const sym = []
  const seenSym = new Set()
  const seenExp = new Set()
  const pushMatch = (re, kind) => {
    re.lastIndex = 0
    let m
    while ((m = re.exec(text)) !== null) {
      const name = m[1]
      if (!name) continue
      const line = lineAt(starts, m.index + Math.max(0, m[0].lastIndexOf(name)))
      addDecl(sym, seenSym, name, line)
      if (/\bexport\b/.test(m[0])) addDecl(exp, seenExp, name, line)
    }
  }
  // Keep these regexes line-anchored so object properties and call arguments do
  // not become declarations.
  pushMatch(/(?:^|\n)[ \t]*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g)
  pushMatch(/(?:^|\n)[ \t]*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/g)
  pushMatch(/(?:^|\n)[ \t]*(?:export\s+)?(?:declare\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)
  pushMatch(/(?:^|\n)[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]{0,120})?=\s*(?:async\s*)?(?:function\b|\([^)\n]{0,200}\)\s*(?::[^=>\n]+)?=>|[A-Za-z_$][\w$]*\s*=>)/g)
  pushMatch(/(?:^|\n)[ \t]*export\s+(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)

  const nameOfVue = /\bdefineOptions\s*\(\s*\{[\s\S]{0,200}?\bname\s*:\s*['"]([^'"]+)['"]/g
  let vm
  while ((vm = nameOfVue.exec(text)) !== null) {
    addDecl(sym, seenSym, vm[1], lineAt(starts, vm.index))
  }

  const http = []
  const seenHttp = new Set()
  const routeRe = /\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\.\s*(get|post|put|patch|delete|options|head|all|use)\s*\(\s*(['"`])(\/[^'"`]*)\3/g
  let rm
  while ((rm = routeRe.exec(text)) !== null) {
    const method = rm[2].toUpperCase()
    const p = rm[4]
    const key = `${method} ${p}`
    if (seenHttp.has(key)) continue
    seenHttp.add(key)
    http.push([method, p, lineAt(starts, rm.index)])
  }

  const imports = []
  const importRe = /(?:from\s*|import\s*\(|require\s*\()\s*['"]([^'"]+)['"]/g
  let im
  while ((im = importRe.exec(text)) !== null) {
    if (!imports.includes(im[1])) imports.push(im[1])
    if (imports.length >= 60) break
  }

  return { exp, sym, http, imp: imports }
}

function mdDecls(text, starts) {
  const sym = []
  const seen = new Set()
  const re = /^#{1,6}\s+(.+?)\s*#*\s*$/gm
  let m
  while ((m = re.exec(text)) !== null) addDecl(sym, seen, clip(m[1], 100), lineAt(starts, m.index))
  return { sym }
}

function sqlDecls(text, starts) {
  const sym = []
  const seen = new Set()
  const re = /\b(?:create|alter)\s+(?:or\s+replace\s+)?(?:table|view|index|function|trigger|schema)\s+(?:if\s+not\s+exists\s+)?[`"]?([\w.$]+)/gi
  let m
  while ((m = re.exec(text)) !== null) addDecl(sym, seen, m[1].replace(/[`"]/g, ''), lineAt(starts, m.index))
  return { sym }
}

function rsDecls(text, starts) {
  const sym = []
  const seen = new Set()
  const re = /(?:^|\n)[ \t]*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|mod|impl)\s+([A-Za-z_]\w*)/g
  let m
  while ((m = re.exec(text)) !== null) addDecl(sym, seen, m[1], lineAt(starts, m.index))
  return { sym }
}

function pyDecls(text, starts) {
  const sym = []
  const seen = new Set()
  const re = /(?:^|\n)[ \t]*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/g
  let m
  while ((m = re.exec(text)) !== null) addDecl(sym, seen, m[1], lineAt(starts, m.index))
  return { sym }
}

function psDecls(text, starts) {
  const sym = []
  const seen = new Set()
  const re = /(?:^|\n)[ \t]*function\s+([A-Za-z_][\w-]*)/gi
  let m
  while ((m = re.exec(text)) !== null) addDecl(sym, seen, m[1], lineAt(starts, m.index))
  return { sym }
}

function cDecls(text, starts) {
  const sym = []
  const seen = new Set()
  const re = /(?:^|\n)[ \t]*(?:template\s*<[^>\n]*>\s*)?(?:class|struct|enum(?:\s+class)?)\s+([A-Za-z_]\w*)/g
  let m
  while ((m = re.exec(text)) !== null) addDecl(sym, seen, m[1], lineAt(starts, m.index))
  return { sym }
}

function facetsFor(rel, kind, extra) {
  const lower = rel.toLowerCase()
  const f = []
  if (/(^|\/)(__tests__|tests?|specs?)\//.test(lower) || /\.(test|spec)\./.test(lower)) f.push('test')
  if (/migrat(e|ion)/.test(lower)) f.push('migration')
  if (kind === 'vue' || /\/(views?|components?|layouts?)\//.test(lower) || kind === 'html' || kind === 'css') f.push('ui')
  if (kind === 'md' || kind === 'markdown') f.push('doc')
  if (kind === 'sql') f.push('sql')
  if (extra?.http?.length) f.push('http')
  if (/router|route|api|endpoint/.test(lower)) f.push('route')
  return f
}

function extractRecord(rel, buf) {
  const kind = path.extname(rel).slice(1).toLowerCase()
  const text = buf.toString('utf8').replace(/^\uFEFF/, '')
  const starts = lineStartsOf(text)
  const lines = text.length === 0 ? 0 : starts.length
  const rec = {
    v: EXTRACTOR_VERSION,
    sha: sha256(buf),
    size: buf.length,
    lines,
    kind,
    facets: [],
    exp: [],
    sym: [],
    http: [],
    imp: [],
    str: [],
    cmt: [],
    doc: '',
  }

  const jsLike = kind === 'ts' || kind === 'tsx' || kind === 'js' || kind === 'jsx' || kind === 'mjs' || kind === 'cjs' || kind === 'vue'
  if (jsLike) {
    Object.assign(rec, jsDecls(text, starts))
    Object.assign(rec, commonLexical(text, starts, 'js'))
    // Vue template text nodes often carry the user-visible Chinese labels.
    if (kind === 'vue') {
      const tm = /<template[^>]*>([\s\S]*)<\/template>/i.exec(text)
      if (tm) {
        const seen = new Set(rec.str.map(([s]) => s))
        for (const chunk of tm[1].split(/<[^>]+>|\r?\n/)) {
          const s = chunk.replace(/\s+/g, ' ').trim()
          if (s.length < 2 || s.length > 80 || !CJK.test(s) || seen.has(s)) continue
          seen.add(s)
          rec.str.push([s, lineAt(starts, tm.index)])
          if (rec.str.length >= 300) break
        }
      }
    }
  } else if (kind === 'rs') {
    Object.assign(rec, rsDecls(text, starts))
    Object.assign(rec, commonLexical(text, starts, 'rs'))
  } else if (kind === 'md' || kind === 'markdown') {
    Object.assign(rec, mdDecls(text, starts))
    rec.doc = clip(text.replace(/^#.*$/gm, '').replace(/```[\s\S]*?```/g, ' ').trim(), 260)
  } else if (kind === 'sql') {
    Object.assign(rec, sqlDecls(text, starts))
    Object.assign(rec, commonLexical(text, starts, 'sql'))
  } else if (kind === 'ps1' || kind === 'psm1') {
    Object.assign(rec, psDecls(text, starts))
    Object.assign(rec, commonLexical(text, starts, 'ps1'))
  } else if (kind === 'py') {
    Object.assign(rec, pyDecls(text, starts))
    Object.assign(rec, commonLexical(text, starts, 'js'))
  } else if (['c', 'cc', 'cpp', 'h', 'hpp'].includes(kind)) {
    Object.assign(rec, cDecls(text, starts))
    Object.assign(rec, commonLexical(text, starts, 'js'))
  } else if (kind === 'json') {
    Object.assign(rec, commonLexical(text, starts, 'json'))
    try {
      const obj = JSON.parse(text)
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        rec.sym = Object.keys(obj).slice(0, 80).map((k) => [k, 1])
      }
    } catch { /* invalid JSON is still searchable by path and strings */ }
  } else {
    Object.assign(rec, commonLexical(text, starts, 'js'))
  }

  // First top-of-file comment doubles as a compact module description.
  if (!rec.doc) {
    const first = rec.cmt.find(([, line]) => line <= 4)
    if (first) rec.doc = clip(first[0], 260)
  }
  // Every identifier, not just the declarations above. This is what lets a
  // lookup answer "where is this method / variable / column used?", which was
  // historically a repeated Select-String/rg command.
  const tokens = new Set()
  for (const m of text.matchAll(/[A-Za-z_$][A-Za-z0-9_$]{2,}/g)) tokens.add(m[0].toLowerCase())
  rec.tok = [...tokens]
  rec.facets = facetsFor(rel, kind, rec)
  return rec
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

// Parse aoci.code.txt section-by-section. Entry names inside a section are
// relative to that section's recorded directory.
function readAociNotes(root, doc, baseline) {
  const file = path.join(root, NOTE_FILE)
  if (!existsSync(file)) return null
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const fresh = new Map()
  let total = 0
  let stale = 0
  let prefix = ''
  for (const line of text.split(/\r?\n/)) {
    const sm = /^===\/<repository>\/(.*?)===$/.exec(line)
    if (sm) {
      prefix = sm[1].replace(/\/+$/, '')
      if (prefix) prefix += '/'
      continue
    }
    const m = /^([^\[]+)\[([A-Z0-9]+)\]: F:(.*?) \| R:(.*?) \| A:(.*?) \| S:(.*)$/.exec(line)
    if (!m) continue
    total++
    const rel = prefix + m[1]
    const current = doc.files[rel]
    const recorded = baseline?.files?.[rel]?.sha256
    if (!current || !recorded || current.sha !== recorded) {
      stale++
      continue
    }
    fresh.set(rel, {
      tags: m[2],
      F: m[3],
      R: m[4],
      A: m[5],
      S: m[6],
    })
  }
  return { fresh, total, stale }
}

function prepareDoc(doc, notes) {
  const list = []
  for (const [rel, r] of Object.entries(doc.files)) {
    const note = notes?.fresh.get(rel)
    const noteHay = note
      ? `${note.tags} ${note.F} ${note.R} ${note.A} ${note.S}`.toLowerCase()
      : ''
    list.push({
      rel,
      relLower: rel.toLowerCase(),
      baseLower: rel.split('/').pop().toLowerCase(),
      relAlpha: rel.toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, ''),
      baseAlpha: rel.split('/').pop().toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, ''),
      tokJoined: ` ${(r.tok ?? []).join(' ')} `,
      r,
      note,
      noteHay,
    })
  }
  return list
}

function termsOf(query) {
  return [...new Set(String(query).toLowerCase().split(/[\s,，;；]+/).filter(Boolean))].slice(0, 8)
}

function queryAlternatives(query) {
  const parts = String(query).split('|').map((part) => part.trim()).filter(Boolean)
  return parts.map((text) => {
    const terms = termsOf(text)
    return { text, lower: text.toLowerCase(), terms }
  }).filter((alt) => alt.terms.length > 0)
}

function noteHasTerm(prep, term) {
  return prep.noteHay !== '' && prep.noteHay.includes(term)
}

function scorePrepared(prep, terms, queryLower) {
  const r = prep.r
  let score = 0
  let hitTerms = 0
  let firstLine = 0
  let noteHit = false

  for (const term of terms) {
    let s = 0
    let line = 0
    if (prep.relLower === term) s += 260
    else if (prep.baseLower === term) s += 180
    else if (prep.baseLower.includes(term)) s += 100
    else if (prep.relLower.includes(term)) s += 80
    else {
      const alpha = term.replace(/[^a-z0-9\u3400-\u9fff]+/g, '')
      if (alpha.length >= 3 && prep.baseAlpha.includes(alpha)) s += 110
      else if (alpha.length >= 3 && prep.relAlpha.includes(alpha)) s += 70
    }

    for (const [name, l] of r.exp ?? []) {
      if (String(name).toLowerCase().includes(term)) {
        if (!line) line = l
        s += 42
        break
      }
    }
    for (const [name, l] of r.sym ?? []) {
      if (String(name).toLowerCase().includes(term)) {
        if (!line) line = l
        s += 18
        break
      }
    }
    for (const [method, p, l] of r.http ?? []) {
      if (`${method} ${p}`.toLowerCase().includes(term) || String(p).toLowerCase().includes(term)) {
        if (!line) line = l
        s += 46
        break
      }
    }
    let strMatched = false
    for (const [str, l] of r.str ?? []) {
      if (String(str).toLowerCase().includes(term)) {
        if (!line) line = l
        if (!strMatched) s += 22
        strMatched = true
        break
      }
    }
    let cmtMatched = false
    for (const [cmt, l] of r.cmt ?? []) {
      if (String(cmt).toLowerCase().includes(term)) {
        if (!line) line = l
        if (!cmtMatched) s += 14
        cmtMatched = true
        break
      }
    }
    if (r.doc && String(r.doc).toLowerCase().includes(term)) {
      s += 18
      if (!line) line = 1
    }
    for (const imp of r.imp ?? []) {
      if (String(imp).toLowerCase().includes(term)) {
        s += 10
        break
      }
    }
    if (term.length >= 3) {
      if (prep.tokJoined.includes(` ${term} `)) {
        s += 30
        if (!line) line = 1
      } else if (term.length >= 5 && prep.tokJoined.includes(term)) {
        s += 12
        if (!line) line = 1
      }
    }
    if ((r.facets ?? []).some((x) => String(x).toLowerCase().includes(term))) s += 4
    if (noteHasTerm(prep, term)) {
      s += 24
      noteHit = true
    }
    if (s > 0) {
      hitTerms++
      score += s
      if (!firstLine && line) firstLine = line
    }
  }

  if (hitTerms === 0) return null
  // Requiring every term makes multi-word paths and feature names precise.
  // If none match all terms the caller falls back to partial matches.
  const full = hitTerms === terms.length
  const q = queryLower
  if (r.facets?.includes('test') && !/(test|spec|测试|单测)/i.test(q)) score *= 0.62
  if (full) score += 40
  return {
    score,
    full,
    line: firstLine || 1,
    noteHit,
  }
}

// A Chinese UI label often lives on the same source line as the route or id it
// opens (for example: menuLeaf("/param-management", "参数管理", ...)). Turn
// those neighbours into low-priority seeds so the first query can reach the
// feature's view/api file too, without building a semantic embedding layer.
function expansionSeeds(initialHits, terms) {
  const counts = new Map()
  const stop = new Set([
    'api', 'apis', 'http', 'https', 'json', 'true', 'false', 'null', 'undefined',
    'string', 'number', 'boolean', 'object', 'default', 'export', 'import', 'const',
    'return', 'async', 'await', 'test', 'tests', 'docs', 'readme',
  ])
  const add = (raw) => {
    // Only route/path-like neighbours. Generic DB fields such as updated_at
    // are shared by hundreds of files and make expansion noise.
    if (!/[-\/]/.test(String(raw))) return
    let s = String(raw).replace(/^[./_:]+|[./_:]+$/g, '').toLowerCase()
    if (s.length < 4 || s.length > 60 || !/[a-z]/.test(s) || stop.has(s)) return
    counts.set(s, (counts.get(s) || 0) + 1)
    const alpha = s.replace(/[^a-z0-9]+/g, '')
    if (alpha.length >= 5 && alpha !== s) counts.set(alpha, (counts.get(alpha) || 0) + 1)
  }
  const tokenRe = /[A-Za-z][A-Za-z0-9]*(?:[-_/][A-Za-z0-9]+)+|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+/g
  for (const h of initialHits.slice(0, 4)) {
    const r = h.prep.r
    const matchedLines = new Set()
    for (const [s, line] of r.str ?? []) {
      if (terms.some((t) => String(s).toLowerCase().includes(t))) matchedLines.add(line)
    }
    for (const [s, line] of r.str ?? []) {
      if (!matchedLines.has(line) && !terms.some((t) => String(s).toLowerCase().includes(t))) continue
      for (const m of String(s).matchAll(tokenRe)) add(m[0])
    }
    for (const [s] of r.cmt ?? []) {
      if (!terms.some((t) => String(s).toLowerCase().includes(t))) continue
      for (const m of String(s).matchAll(tokenRe)) add(m[0])
    }
  }
  return [...counts]
    .filter(([s]) => !terms.includes(s))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([s]) => s)
}

function describeMatches(prep, terms) {
  const r = prep.r
  const facts = []
  const matchAny = (s) => terms.some((t) => String(s).toLowerCase().includes(t))
  for (const [name, l] of r.exp ?? []) if (matchAny(name)) facts.push(`导出 ${name}@L${l}`)
  for (const [name, l] of r.sym ?? []) if (matchAny(name)) facts.push(`符号 ${name}@L${l}`)
  for (const [s, l] of r.str ?? []) if (matchAny(s)) facts.push(`字面量 ${JSON.stringify(clip(s, 72))}@L${l}`)
  for (const [s, l] of r.cmt ?? []) if (matchAny(s)) facts.push(`注释 ${clip(s, 72)}@L${l}`)
  const unique = uniqueBy(facts)
  const shown = unique.slice(0, 3)
  return { facts: shown, more: Math.max(0, unique.length - shown.length) }
}

// Read a small amount of source evidence only for the chosen results. The
// index still supplies ranking; source lines supply the exact occurrence and
// (when requested) local context for token-only matches.
function sourceEvidence(root, rel, terms, context) {
  let text
  try {
    text = readFileSync(path.join(root, rel), 'utf8')
  } catch {
    return null
  }
  const lines = text.split(/\r?\n/)
  const hits = []
  let total = 0
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i].toLowerCase()
    if (!terms.some((term) => term && lower.includes(term))) continue
    total++
    if (hits.length < 12) hits.push({ line: i + 1, index: i, text: clip(lines[i], 150) })
  }
  if (hits.length === 0) return null
  if (context === 0) {
    return { total, plain: hits.slice(0, 2), blocks: [] }
  }
  const blocks = hits.slice(0, 1).map((h) => {
    const from = Math.max(0, h.index - context)
    const to = Math.min(lines.length - 1, h.index + context)
    const block = []
    for (let i = from; i <= to; i++) {
      block.push({ line: i + 1, hit: i === h.index, text: clip(lines[i], 140) })
    }
    return { line: h.line, block }
  })
  return { total, plain: [], blocks }
}

function renderHit(prep, idx, hit, terms, context = 0) {
  const r = prep.r
  const tagList = [...new Set([r.kind, ...(r.facets ?? [])])].slice(0, 4).join(',')
  const out = []
  const abs = posix(path.join(prep.root, prep.rel))
  const evidence = sourceEvidence(prep.root, prep.rel, terms, context)
  const line = evidence?.plain?.[0]?.line ?? evidence?.blocks?.[0]?.line ?? hit.line
  out.push(`${idx}. ${abs}:${line} [${tagList}]`)
  const { facts, more } = describeMatches(prep, terms)
  if (facts.length) out.push(`   命中: ${facts.join(' · ')}${more ? ` · +${more}` : ''}`)
  if (evidence) {
    for (const e of evidence.plain) out.push(`   代码: L${e.line}: ${e.text}`)
    for (const b of evidence.blocks) {
      out.push(`   代码 L${b.line}:`)
      for (const l of b.block) out.push(`     ${l.hit ? '>' : ' '} ${l.line}: ${l.text}`)
    }
  }

  const matchAny = (s) => terms.some((t) => String(s).toLowerCase().includes(t))
  const matchedHttp = (r.http ?? []).filter(([m, p]) => matchAny(m) || matchAny(p) || matchAny(`${m} ${p}`))
  if (matchedHttp.length) {
    out.push(`   接口: ${matchedHttp.slice(0, 5).map(([m, p, l]) => `${m} ${p}@L${l}`).join(' · ')}`)
  }
  const expLeft = (r.exp ?? []).filter(([n]) => !matchAny(n)).slice(0, 4)
  if (expLeft.length) {
    out.push(`   导出: ${expLeft.map(([n, l]) => `${n}@L${l}`).join('，')}`)
  }
  // A few symbols make a file recognizable even when the query hit path or a label.
  const summaryNames = uniqueBy([...(r.exp ?? []), ...(r.sym ?? [])], (x) => x[0])
    .filter(([n]) => !matchAny(n))
    .slice(0, 4)
  if (summaryNames.length && !expLeft.length) {
    out.push(`   符号: ${summaryNames.map(([n, l]) => `${n}@L${l}`).join('，')}`)
  }
  if (r.doc) out.push(`   说明: ${clip(r.doc, 180)}`)
  if (prep.note) {
    const n = prep.note
    const bits = []
    if (n.F && n.F !== '-') bits.push(`F:${clip(n.F, 140)}`)
    if (n.S && n.S !== '-' && n.S !== 'none') bits.push(`S:${clip(n.S, 110)}`)
    if (bits.length) out.push(`   笔记(源码哈希一致): ${bits.join(' | ')}`)
  }
  return out
}

export function createRepoIndex(options) {
  if (!options || !options.root) throw new Error('aoci-lite: root is required')
  const root = path.resolve(options.root)
  const indexPath = options.indexFile ? path.resolve(options.indexFile) : path.join(root, INDEX_REL)

  let doc = null
  let prepared = null
  let preparedDoc = null
  let notesCache = null
  let notesForDoc = null

  function readCachedDoc() {
    const cached = readJson(indexPath)
    if (!cached || cached.version !== LITE_INDEX_VERSION || cached.root !== posix(root)) return null
    if (!cached.files || typeof cached.files !== 'object') return null
    return cached
  }

  function sync() {
    const t0 = Date.now()
    const prev = doc ?? readCachedDoc()
    if (doc === null) doc = prev
    const files = {}
    const prevFiles = prev?.files ?? {}
    const rels = listSourceFiles(root)
    let added = 0
    let changedFiles = 0
    let reused = 0
    let skipped = 0

    for (const rel of rels) {
      let buf
      try {
        buf = readFileSync(path.join(root, rel))
      } catch {
        skipped++
        continue
      }
      if (buf.includes(0)) { skipped++; continue }
      const sha = sha256(buf)
      const old = prevFiles[rel]
      if (old && old.sha === sha && old.v === EXTRACTOR_VERSION) {
        files[rel] = old
        reused++
        continue
      }
      try {
        const rec = extractRecord(rel, buf)
        rec.sha = sha
        files[rel] = rec
        if (old) changedFiles++
        else added++
      } catch (error) {
        skipped++
        // Keep a lightweight uncached record so the file is still findable.
        files[rel] = {
          v: EXTRACTOR_VERSION, sha, size: buf.length, lines: 0, kind: path.extname(rel).slice(1).toLowerCase(),
          facets: [], exp: [], sym: [], http: [], imp: [], str: [], cmt: [], doc: '', error: String(error?.message ?? error).slice(0, 160),
        }
      }
    }

    const removed = Object.keys(prevFiles).filter((rel) => !(rel in files)).length
    const didChange = added + changedFiles + removed > 0 || prev === null
    if (didChange) {
      doc = { version: LITE_INDEX_VERSION, root: posix(root), updatedAt: new Date().toISOString(), files }
      try {
        mkdirSync(path.dirname(indexPath), { recursive: true })
        const tmp = `${indexPath}.${process.pid}.tmp`
        writeFileSync(tmp, JSON.stringify(doc), 'utf8')
        renameSync(tmp, indexPath)
      } catch (error) {
        // The in-memory result is still usable; the next call will retry.
        try { writeFileSync(indexPath, JSON.stringify(doc), 'utf8') } catch { /* ignore */ }
      }
      preparedDoc = null
      prepared = null
      notesForDoc = null
      notesCache = null
    }

    return {
      changed: didChange,
      added,
      changedFiles,
      removed,
      reused,
      files: Object.keys(files).length,
      skipped,
      ms: Date.now() - t0,
    }
  }

  function ensureDoc() {
    if (doc === null) readCachedDoc() // sync() establishes it
  }

  function getNotes() {
    if (notesForDoc === doc && notesCache !== null) return notesCache
    const baseline = readJson(path.join(root, BASELINE_FILE))
    notesCache = readAociNotes(root, doc, baseline)
    notesForDoc = doc
    return notesCache
  }

  function getPrepared() {
    ensureDoc()
    const notes = getNotes()
    if (preparedDoc === doc && prepared !== null) return prepared
    prepared = prepareDoc(doc, notes)
    preparedDoc = doc
    return prepared
  }

  function lookup(query, opts = {}) {
    const q = String(query ?? '').trim()
    if (!q) throw new Error('aoci: query 不能为空')
    if (q.length > 400) throw new Error('aoci: query 过长（最多 400 字）')
    const limit = Math.max(1, Math.min(MAX_LIMIT, Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : DEFAULT_LIMIT))
    const context = Math.max(0, Math.min(MAX_CONTEXT, Number.isFinite(opts.context) ? Math.trunc(opts.context) : 0))
    const stats = sync()
    const list = getPrepared()
    const alternatives = queryAlternatives(q)
    if (alternatives.length === 0) {
      return `aoci · 没有匹配 “${clip(q, 80)}”。换一个路径片段、符号名或功能词（索引已更新，${stats.files} 文件）。`
    }
    const terms = [...new Set(alternatives.flatMap((alt) => alt.terms))].slice(0, 16)
    const qLower = q.toLowerCase()

    const scored = []
    for (const prep of list) {
      // A short identity shortcut: exact path suffix/name always deserves a look.
      let short = 0
      let best = null
      for (const alt of alternatives) {
        if (prep.relLower === alt.lower) short = Math.max(short, 500)
        if (prep.baseLower === alt.lower) short = Math.max(short, 400)
        const hit = scorePrepared(prep, alt.terms, alt.lower)
        if (!hit) continue
        if (!best || (hit.full && !best.full) || (hit.full === best.full && hit.score > best.score)) best = hit
      }
      if (!best) continue
      scored.push({ prep, ...best, score: best.score + short })
    }
    scored.sort((a, b) => b.score - a.score || a.prep.rel.length - b.prep.rel.length || a.prep.rel.localeCompare(b.prep.rel))
    let chosen = scored.filter((x) => x.full)
    let partial = false
    if (chosen.length === 0 && scored.length > 0) {
      chosen = scored
      partial = true
    }

    const total = chosen.length
    const initialHits = chosen.slice(0, limit)
    let hits = initialHits
    let related = 0
    if (alternatives.length === 1 && !partial && initialHits.length > 0 && initialHits.length < limit) {
      const seeds = expansionSeeds(initialHits, terms)
      if (seeds.length) {
        const have = new Set(chosen.map((x) => x.prep.rel))
        const extras = new Map()
        for (const seed of seeds) {
          for (const prep of list) {
            if (have.has(prep.rel)) continue
            const h = scorePrepared(prep, [seed], `${qLower} ${seed}`)
            if (!h || h.score < 80) continue
            const old = extras.get(prep.rel)
            if (!old || h.score > old.score) {
              extras.set(prep.rel, { prep, ...h, via: seed, score: h.score })
            }
          }
        }
        const add = [...extras.values()]
          .sort((a, b) => b.score - a.score || a.prep.rel.length - b.prep.rel.length || a.prep.rel.localeCompare(b.prep.rel))
          .slice(0, limit - initialHits.length)
        if (add.length) {
          hits = [...initialHits, ...add]
          related = add.length
        }
      }
    }
    if (hits.length === 0) {
      return `aoci · 没有匹配 “${clip(q, 80)}”。换一个路径片段、符号名或功能词（索引已更新，${stats.files} 文件）。`
    }

    const out = []
    const delta = stats.changed
      ? `索引已增量更新：改${stats.changedFiles}，增${stats.added}，删${stats.removed}，复用${stats.reused}（${stats.ms}ms）`
      : `索引最新（${stats.files} 文件）`
    out.push(`aoci · 命中 ${total}${partial ? '（部分词）' : ''}${related ? ` · 相关 ${related}` : ''} · 显示 ${hits.length} · ${delta}`)
    out.push('')
    hits.forEach((h, i) => {
      const p = h.prep
      out.push(...renderHit({ ...p, root }, i + 1, h, h.via ? [...terms, h.via] : terms, context))
    })
    if (total > initialHits.length) out.push(`\n还有 ${total - initialHits.length} 条；加词缩小范围或提高 limit（最多 ${MAX_LIMIT}）。`)
    return out.join('\n')
  }

  return {
    root,
    indexPath,
    sync,
    lookup,
    get doc() { return doc },
  }
}
