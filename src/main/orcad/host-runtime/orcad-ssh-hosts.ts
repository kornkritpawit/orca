import { ORCAD_MANAGED_ACTIVATION_ROOT_ENV } from '#shared/remote-runtime/serve-supervisor/orcad-managed-launch-env'
import { quitTeardownStartGate } from '../../host/quit-teardown-start-gate'
import { installSshBridgeBeforeReady } from '../../ipc/ssh/ssh-connect-flow'
import { beginSshShutdown } from '../../ipc/ssh/ssh-shutdown-drain'
import { setNodeDistMirrorSettingReader } from '../../node-runtime/node-dist-mirror-setting'
import type { Store } from '../../persistence/loading-store/store'
import { onSystemResume } from '../../power/system-power-lifecycle'
import { retireRemoteRuntimeTransports } from '../../runtime/environments/connections/runtime-environment-transport-retirement'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { startSshApplication } from '../../ssh/application/ssh-application'
import { setSshDesktopHost } from '../../ssh/application/ssh-desktop-host'

/** The SSH hosts of a server with no window: paired clients add and connect them over RPC. It can
 *  ask nobody for a password or passphrase, so a host signs in with a key or an agent.
 *  Returns what closes their connections, or null where SSH is another Orca's to manage. */
export async function startOrcadSsh(
  runtime: OrcaRuntimeService,
  store: Store
): Promise<(() => Promise<void>) | null> {
  // An SSH host's or distro's own server is reached through the Orca that installed it.
  if (process.env[ORCAD_MANAGED_ACTIVATION_ROOT_ENV]) {
    return null
  }
  let stopResume = (): void => {}
  setNodeDistMirrorSettingReader(() => store.getSettings().nodeDistMirrorUrl)
  setSshDesktopHost({
    hasDocument: () => false,
    publish: () => false,
    reposChanged: () => runtime.parts.events.notifyReposChanged(),
    onHostResume: (listener) => (stopResume = onSystemResume(listener)),
    loadRuntimeTransports: async () => ({
      invalidateRuntimeEnvironmentTransport: retireRemoteRuntimeTransports
    }),
    clearTargetBrowserStorage: async () => {}
  })
  await startSshApplication({
    store,
    runtime,
    // Its requests are a window's; paired clients use the ssh.* RPC methods.
    register: () => {},
    beforeReady: () => installSshBridgeBeforeReady(store, runtime)
  })
  return async () => {
    quitTeardownStartGate.start()
    stopResume()
    await beginSshShutdown()
  }
}
