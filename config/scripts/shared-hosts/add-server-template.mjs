#!/usr/bin/env node
// Ships this build's server for SSH hosts: the official template's native files plus our JavaScript.
// add-server-template.mjs <official resources dir> <packaged app resources dir>
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const MOBILE_WEB = 'out/mobile-web/'
const PACKAGED_ROOT = 'app.asar.unpacked/'
const ours = resolve('out/orcad')
const [official, app] = process.argv.slice(2).map((dir) => resolve(dir))
if (!official || !app) {
  throw new Error('Usage: add-server-template.mjs <official resources> <app resources>')
}
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

const template = join(app, 'orcad-template')
cpSync(join(official, 'orcad-template'), template, { recursive: true })
// The template reads these from the app, checksummed as the official release signed them.
for (const name of readdirSync(official)) {
  if (name === 'ripgrep' || name.startsWith('agent-browser-')) {
    cpSync(join(official, name), join(app, name), { recursive: true })
  }
}
const manifestPath = join(template, 'orcad-template.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const { commonSha256: common, packagedCommonPaths: packaged } = manifest

for (const files of [common, packaged]) {
  for (const name of Object.keys(files).filter((key) => key.startsWith(MOBILE_WEB))) {
    delete files[name]
  }
}
for (const entry of readdirSync(join(ours, MOBILE_WEB), { recursive: true, withFileTypes: true })) {
  if (entry.isFile()) {
    const path = join(entry.parentPath, entry.name)
    const name = path.slice(ours.length + 1).replaceAll('\\', '/')
    common[name] = sha256(path)
    packaged[name] = `${PACKAGED_ROOT}${name}`
  }
}

const replaced = []
for (const name of Object.keys(common)) {
  const source = join(ours, name)
  if (name in packaged || !existsSync(source) || sha256(source) === common[name]) {
    continue
  }
  copyFileSync(source, join(template, name))
  common[name] = sha256(source)
  replaced.push(name)
}
if (!replaced.includes('orcad.js')) {
  throw new Error('The official orcad.js was kept, so shared SSH hosts would ask for an update')
}
for (const [name, path] of Object.entries(packaged)) {
  if (existsSync(join(app, path)) && sha256(join(app, path)) === common[name]) {
    continue
  }
  // Release and local builds minify shared packages differently; carry the official copy instead.
  if (!existsSync(join(official, path)) || sha256(join(official, path)) !== common[name]) {
    throw new Error(`No copy of ${name} matches the server template`)
  }
  mkdirSync(dirname(join(template, name)), { recursive: true })
  copyFileSync(join(official, path), join(template, name))
  delete packaged[name]
}
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
console.log(`[shared-hosts] server template ready; replaced ${replaced.join(', ')}`)
