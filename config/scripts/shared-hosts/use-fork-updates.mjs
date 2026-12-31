#!/usr/bin/env node
// Points app updates at this fork. Run in CI only, so the source stays identical to upstream and merges cleanly.
import { readFileSync, writeFileSync } from 'node:fs'

const [owner, repo] = (process.argv[2] ?? '').split('/')
if (!/^[\w.-]+$/.test(owner ?? '') || !/^[\w.-]+$/.test(repo ?? '')) {
  throw new Error('Usage: use-fork-updates.mjs <owner>/<repo>')
}

const replacements = [
  [
    'src/main/updater/releases/updater-release-feed-fetch.ts',
    'https://github.com/stablyai/orca/releases.atom',
    `https://github.com/${owner}/${repo}/releases.atom`
  ],
  [
    'src/main/updater/releases/updater-release-feed-fetch.ts',
    String.raw`github\.com\/stablyai\/orca\/releases`,
    String.raw`github\.com\/${owner}\/${repo}\/releases`
  ],
  [
    'src/main/updater/releases/updater-release-readiness.ts',
    'https://github.com/stablyai/orca/releases/download',
    `https://github.com/${owner}/${repo}/releases/download`
  ],
  ['config/electron-builder.config.cjs', "owner: 'stablyai',", `owner: '${owner}',`],
  ['config/electron-builder.config.cjs', "devChannelRepo ?? 'orca'", `devChannelRepo ?? '${repo}'`]
]

for (const [file, from, to] of replacements) {
  const source = readFileSync(file, 'utf8')
  // An upstream rename must stop the build; otherwise the app would update back to the official one.
  if (source.split(from).length !== 2) {
    throw new Error(`Expected exactly one "${from}" in ${file}`)
  }
  writeFileSync(
    file,
    source.replace(from, () => to)
  )
}
console.log(`[shared-hosts] updates come from ${owner}/${repo}`)
