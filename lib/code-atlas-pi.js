// Call the existing read-only PI helper (dsh-pi-pipeline/scheduler/pi_ask.py).
// Kept in one small adapter so tests can inject a fake asker and never start PI.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

export const DEFAULT_MODEL = 'tiangong/qwen4-35b-a3b'
export const DEFAULT_PI_ASK = 'C:\\Tools\\dsh-pi-pipeline\\scheduler\\pi_ask.py'

function killTree(pid) {
  try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {}) } catch { /* ignore */ }
}

export function askPi(prompt, { cwd, model = DEFAULT_MODEL, script = DEFAULT_PI_ASK, timeoutMs = 600000, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('code_atlas 已取消')); return }
    if (!fs.existsSync(script)) { reject(new Error(`找不到 PI 只读调用脚本：${script}`)); return }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-atlas-pi-'))
    const promptFile = path.join(dir, 'prompt.txt')
    fs.writeFileSync(promptFile, prompt, 'utf8')
    const play = spawn('python', [script, '--prompt-file', promptFile, '--cwd', cwd, '--model', model, '--read-only', '1', '--timeout', String(Math.max(1, Math.ceil(timeoutMs / 1000)))], {
      cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''; let stderr = ''
    const onAbort = () => killTree(play.pid)
    signal?.addEventListener('abort', onAbort, { once: true })
    const cleanup = () => { signal?.removeEventListener('abort', onAbort); try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} }
    let settled = false
    play.stdout.on('data', (c) => { stdout += c.toString('utf8') })
    play.stderr.on('data', (c) => { stderr += c.toString('utf8') })
    play.on('error', (e) => { if (!settled) { settled = true; cleanup(); reject(new Error(`无法启动 PI：${e.message}`)) } })
    play.on('close', (code) => {
      if (settled) return
      settled = true; cleanup()
      if (signal?.aborted) { reject(new Error('code_atlas 已取消')); return }
      const line = stdout.trim().split('\n').pop() || ''
      let parsed
      try { parsed = JSON.parse(line) } catch {
        reject(new Error(`PI 返回不可解析（exit ${code ?? '?'}）：${(stdout + stderr).trim().slice(0, 2000)}`)); return
      }
      if (!parsed.ok) { reject(new Error(`PI 调用失败：${String(parsed.error || parsed.output || 'unknown').slice(0, 2000)}`)); return }
      resolve(parsed.output || '')
    })
  })
}
