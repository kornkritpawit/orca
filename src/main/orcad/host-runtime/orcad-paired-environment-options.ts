import { createOrchestrationEnvironmentTransport } from '../../runtime/environments/requests/orchestration-environment-transport'
import {
  keepServerSharedBotHosts,
  type ServerSharedBotHosts
} from '../../bots/shared-with-me/server-shared-bot-hosts'
import type { Store } from '../../persistence/loading-store/store'
import type { RuntimeConstructionDependencies } from '../../runtime/construction/runtime-construction-dependencies'
import type { HeadlessHostPhones } from './orcad-server-notifications'
import type { OrcaRuntimeRpcServer } from '../../runtime/rpc/server/runtime-rpc'

type PairedEnvironmentRuntimeOptions = Required<
  Pick<
    RuntimeConstructionDependencies,
    'orchestrationEnvironmentTransport' | 'getPairedDeviceName' | 'getPairedDeviceAccount'
  >
>

/** Runtime options for this host's pairings: the servers it dials and the devices paired to it. */
export function createOrcadPairedEnvironmentOptions(
  /** Whose shares this host keeps; null in the desktop's backend, which installs its own. */
  sharedHostsOwner: { userDataPath: string; store: Store } | null,
  onEnvironmentVerified?: PairedEnvironmentRuntimeOptions['orchestrationEnvironmentTransport']['onEnvironmentVerified'],
  relayPhonesToSavedServers = false
): {
  sharedHosts: ServerSharedBotHosts | null
  runtimeOptions: PairedEnvironmentRuntimeOptions
  /** RPC owns the device registry and starts after the runtime; the result unbinds it. */
  bindRpc: (
    rpc: Pick<
      OrcaRuntimeRpcServer,
      'pairedDeviceName' | 'pairedDeviceTypist' | 'setMobileDesktopRelayHosts'
    >,
    notifications: HeadlessHostPhones['notifications']
  ) => () => void
} {
  let rpc: Pick<OrcaRuntimeRpcServer, 'pairedDeviceName' | 'pairedDeviceTypist'> | null = null
  const sharedHosts = sharedHostsOwner
    ? keepServerSharedBotHosts(sharedHostsOwner.userDataPath, sharedHostsOwner.store)
    : null
  return {
    sharedHosts,
    runtimeOptions: {
      // A headless host is a Run home too; it places workers on its own paired servers (#36853).
      orchestrationEnvironmentTransport: {
        ...createOrchestrationEnvironmentTransport(),
        ...(onEnvironmentVerified ? { onEnvironmentVerified } : {})
      },
      getPairedDeviceName: (pairedDeviceId) => rpc?.pairedDeviceName(pairedDeviceId) ?? null,
      getPairedDeviceAccount: (pairedDeviceId, connectionClaim) =>
        rpc?.pairedDeviceTypist(pairedDeviceId, connectionClaim) ?? null
    },
    bindRpc: (server, notifications) => {
      rpc = server
      if (!relayPhonesToSavedServers || !sharedHostsOwner) {
        return () => {}
      }
      let unbind: (() => void) | null = null
      let unbound = false
      // Phones paired here reach this host's saved servers through it, as through a desktop.
      // Loaded off the startup path: it pulls in the large server transport graph.
      void import('./orcad-relay-hosts')
        .then(({ createOrcadRelayHosts }) => {
          if (unbound) {
            return
          }
          const relayHosts = createOrcadRelayHosts(sharedHostsOwner.userDataPath, {
            notifications,
            readNotificationSettings: () => sharedHostsOwner.store.getSettings().notifications
          })
          server.setMobileDesktopRelayHosts(relayHosts.hosts)
          unbind = () => {
            server.setMobileDesktopRelayHosts(null)
            relayHosts.stop()
          }
        })
        .catch((error: unknown) => {
          console.warn('[orcad] Could not start the phone relay:', error)
        })
      return () => {
        unbound = true
        unbind?.()
      }
    }
  }
}
