import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('package manifest matches the files on disk', () => {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@local/prompt-questionnaire')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'))
  assert.equal(pkg.engines.dsh, '^0.4.0-rc.1')

  for (const [key, target] of Object.entries(pkg.exports)) {
    if (key.includes('*')) continue
    assert.ok(existsSync(path.resolve(root, target)), 'missing export target ' + target)
  }
  for (const pattern of pkg.files) {
    if (pattern.includes('*')) continue
    assert.ok(existsSync(path.resolve(root, pattern)), 'missing packaged file ' + pattern)
  }
  for (const required of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'README.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(required), 'files misses ' + required)
  }
})

test('bundle patch inserts the Host row with the plugin package name', () => {
  const patch = readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /^- insert:/m)
  assert.match(patch, /^\s+- id: prompt-questionnaire$/m)
  assert.match(patch, /^\s+name: '@local\/prompt-questionnaire'$/m)
  assert.match(patch, /maxQuestions: 6/)
  assert.match(patch, /order: 10600/)
})

test('locale metadata is complete in English and Chinese', () => {
  for (const language of ['en', 'zh']) {
    const locale = JSON.parse(readFileSync(path.join(root, 'locale', language + '.json'), 'utf8'))
    assert.equal(typeof locale.meta.title, 'string')
    assert.ok(locale.meta.title.length > 0)
    assert.equal(typeof locale.meta.description, 'string')
    assert.ok(locale.meta.description.length > 60)
    assert.equal(locale.meta.detail, undefined, 'README fallback is used; no image detail is declared')
  }
  const en = JSON.parse(readFileSync(path.join(root, 'locale/en.json'), 'utf8'))
  const zh = JSON.parse(readFileSync(path.join(root, 'locale/zh.json'), 'utf8'))
  assert.equal(en.meta.title, 'Prompt questionnaire')
  assert.equal(zh.meta.title, '提示词问卷')
})

test('the icon is a valid-sized original SVG without scripts or external references', () => {
  const iconPath = path.join(root, 'icon.svg')
  const icon = readFileSync(iconPath, 'utf8')
  assert.ok(statSync(iconPath).size < 256 * 1024)
  assert.match(icon, /^<svg\b/)
  assert.match(icon, /width="36" height="36" viewBox="0 0 36 36"/)
  assert.match(icon, /aria-label="Prompt questionnaire"/)
  assert.doesNotMatch(icon, /<script|<style|on\w+=|href=|url\(https?:|foreignObject/i)
  assert.match(icon, /url\(#pqPaper\)/)
  assert.match(icon, /url\(#pqClip\)/)
})

test('client and host files parse as JavaScript', () => {
  const client = readFileSync(path.join(root, 'client.js'), 'utf8')
  const host = readFileSync(path.join(root, 'index.js'), 'utf8')
  assert.doesNotThrow(() => new Function(client), 'client.js has a syntax error')
  assert.match(client, /window\.__ModuleLoader__\.load\(/)
  assert.match(client, /id: '@local\/prompt-questionnaire'/)
  assert.match(client, /useSyncExternalStore/)
  assert.match(client, /conversation\.input\.left/)
  assert.match(client, /conversation\.composer\.dock/)
  assert.doesNotMatch(client, /document\.body|document\.createElement|@deepseek-ai\/dsh-client-ui-primitives/)
  assert.match(host, /export function apply\(/)
  assert.match(host, /export const inject = \['systemPrompt', 'commands', 'agents'\]/)
})

test('the client uses only theme tokens advertised by the running Theme inspector', () => {
  const client = readFileSync(path.join(root, 'client.js'), 'utf8')
  const allowed = new Set([
    '--dsw-alias-bg-base',
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-bg-overlay',
    '--dsw-alias-border-l1',
    '--dsw-alias-border-l2',
    '--dsw-alias-brand-primary',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-state-idle-primary',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-warn-primary',
    '--dsw-specific-sidebar-fill',
  ])
  const used = [...client.matchAll(/--dsw-[a-z0-9-]+/g)].map(match => match[0])
  for (const token of used) assert.ok(allowed.has(token), 'unadvertised theme token ' + token)
  assert.ok(used.length > 0)
})
