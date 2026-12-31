#!/usr/bin/env node
// Points app updates at this fork. Run in CI only, so the source stays identical to upstream and merges cleanly.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const [owner, repo] = (process.argv[2] ?? '').split('/')
if (!/^[\w.-]+$/.test(owner ?? '') || !/^[\w.-]+$/.test(repo ?? '')) {
  throw new Error('Usage: use-fork-updates.mjs <owner>/<repo>')
}

// Written plainly in URLs and with escaped slashes in the patterns that check them.
const OFFICIAL = String.raw`stablyai(\\)?/orca(\\)?/releases`

function filesNamingOfficialReleases() {
  const result = spawnSync('git', ['grep', '-lE', OFFICIAL, '--', 'src', ':!*.test.*'], {
    encoding: 'utf8'
  })
  // git grep exits 1 when nothing matches.
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git grep failed: ${result.stderr}`)
  }
  return result.stdout.split('\n').filter(Boolean)
}

const files = filesNamingOfficialReleases()
if (!files.some((file) => file.startsWith('src/main/updater/'))) {
  throw new Error('Found no update addresses; upstream moved them')
}
for (const file of files) {
  writeFileSync(
    file,
    readFileSync(file, 'utf8')
      .replaceAll('stablyai/orca/releases', () => `${owner}/${repo}/releases`)
      .replaceAll('stablyai\\/orca\\/releases', () => `${owner}\\/${repo}\\/releases`)
  )
}

const config = 'config/electron-builder.config.cjs'
const source = readFileSync(config, 'utf8')
const published = source
  .replace("owner: 'stablyai',", () => `owner: '${owner}',`)
  .replace("devChannelRepo ?? 'orca'", () => `devChannelRepo ?? '${repo}'`)
  // These builds are unsigned, and Windows would refuse an update that names a publisher.
  .replace('...(isWinDevChannel ? {} : { publisherName: WINDOWS_RELEASE_PUBLISHER_NAMES })', '')
  .replace(
    '...(isWinDevChannel ? { verifyUpdateCodeSignature: false } : {}),',
    'verifyUpdateCodeSignature: false,'
  )
writeFileSync(config, published)

if (filesNamingOfficialReleases().length > 0 || published.includes("owner: 'stablyai'")) {
  throw new Error('The app would still update to the official release')
}
if (
  !published.includes(`owner: '${owner}'`) ||
  published.includes('publisherName: WINDOWS_RELEASE_PUBLISHER_NAMES') ||
  !published.includes('\n    verifyUpdateCodeSignature: false,')
) {
  throw new Error(`Could not set the publisher in ${config}; upstream changed it`)
}
console.log(`[shared-hosts] updates come from ${owner}/${repo} (${files.length} files)`)
