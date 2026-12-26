// Development-only helper: list or search a bounded directory inside the running DSH install.
import fs from 'node:fs'
import path from 'node:path'

const [, , command, ...args] = process.argv

function packageRoot() {
  const install = process.env.DSH_INSTALL_DIR
  if (!install) throw new Error('DSH_INSTALL_DIR is missing')
  return install
}

function listDir(dir, depth) {
  const maxDepth = depth === undefined ? 0 : Number(depth)
  const walk = (current, left) => {
    let entries
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch (error) {
      console.log('ERR ' + current + ' ' + error.message)
      return
    }
    for (const entry of entries.slice(0, 400)) {
      const full = path.join(current, entry.name)
      let extra = ''
      if (entry.isFile()) {
        try { extra = ' (' + fs.statSync(full).size + ')' } catch {}
      }
      console.log(full + extra)
      if (entry.isDirectory() && left > 0) walk(full, left - 1)
    }
  }
  walk(dir, maxDepth)
}

function search(dir, literal, maxHits) {
  const limit = maxHits === undefined ? 40 : Number(maxHits)
  let hits = 0
  const walk = (current, depth) => {
    if (hits >= limit || depth > 8) return
    let entries
    try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch (error) { return }
    for (const entry of entries) {
      if (hits >= limit) return
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (['node_modules', '.git', 'dist', 'lib'].includes(entry.name) && current !== dir) continue
        walk(full, depth + 1)
        continue
      }
      if (!/\.(?:[cm]?[jt]sx?|json|md|yml)$/.test(entry.name)) continue
      try {
        if (fs.statSync(full).size > 2 * 1024 * 1024) continue
        const text = fs.readFileSync(full, 'utf8')
        const lines = text.split(/\r?\n/)
        for (let i = 0; i < lines.length && hits < limit; i += 1) {
          if (lines[i].includes(literal)) {
            hits += 1
            console.log(full + ':' + (i + 1) + ': ' + lines[i].slice(0, 240))
          }
        }
      } catch {}
    }
  }
  walk(dir, 0)
}

try {
  if (command === 'root') {
    console.log(packageRoot())
    console.log(fs.readdirSync(path.join(path.dirname(path.dirname(packageRoot())), '@deepseek-ai')).slice(0, 400).join('\n'))
  } else if (command === 'ls') {
    listDir(args[0], args[1])
  } else if (command === 'grep') {
    search(args[0], args[1], args[2])
  } else {
    console.log('usage: root | ls <dir> [depth] | grep <dir> <literal> [maxHits]')
  }
} catch (error) {
  console.error(error.stack || error)
  process.exitCode = 1
}
