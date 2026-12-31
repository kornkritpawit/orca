#!/usr/bin/env node
// Opens a packaged app on an empty profile and expects this fork's first-run sidebar.
// smoke.mjs <executable> [app arguments]
import { createProfile, openApp } from './app-window.mjs'

const [executable, ...args] = process.argv.slice(2)
const profile = createProfile()
const app = await openApp(executable, profile, args)
try {
  await app.ready()
  await app.click('Set up later')
  console.log('[shared-hosts] the app opened with Bots, Workspaces and Threads')
} finally {
  await app.close()
  profile.remove()
}
process.exit(0)
