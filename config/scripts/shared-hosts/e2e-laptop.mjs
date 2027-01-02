#!/usr/bin/env node
// The laptop half of e2e.sh: pairs with a hub, then types on a host only the hub can reach.
// e2e-laptop.mjs <Orca.app> <pairing link> <marker>
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { createProfile, openApp } from './app-window.mjs'

const [appPath, link, marker] = process.argv.slice(2)
const cli = join(appPath, 'Contents/Resources/bin/orca')
const pair = ['environment', 'add', '--name', 'hub', '--pairing-code', link]
const profile = createProfile()
const paired = spawnSync(cli, pair, { env: profile.env, encoding: 'utf8' })
if (paired.status !== 0) {
  throw new Error(`Pairing failed: ${paired.stderr || paired.stdout}`)
}

const stranger = createProfile()
const reused = spawnSync(cli, pair, { env: stranger.env })
stranger.remove()
if (reused.status === 0) {
  throw new Error('A used pairing link worked a second time')
}

const app = await openApp(join(appPath, 'Contents/MacOS/Orca'), profile)
try {
  await app.ready()
  await app.click('Set up later')
  const workspace = `[...document.querySelectorAll('*')].find((e) => e.children.length === 0 && e.innerText === 'main' && e.getBoundingClientRect().x < 200)`
  await app.waitFor("the hub's project", `Boolean(${workspace})`)
  await app.evaluate(`(() => {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      ${workspace}.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }))
    }
  })()`)
  await app.waitFor('a terminal', "Boolean(document.querySelector('.xterm-helper-textarea'))")
  await new Promise((resolve) => setTimeout(resolve, 4000))
  await app.evaluate("document.querySelector('.xterm-helper-textarea').focus()")
  await app.typeLine(`echo ${marker} > from-laptop.txt`)
  await new Promise((resolve) => setTimeout(resolve, 3000))
} finally {
  await app.close()
  profile.remove()
}
process.exit(0)
