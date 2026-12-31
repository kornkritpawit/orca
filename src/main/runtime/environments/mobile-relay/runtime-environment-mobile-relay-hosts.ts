import {
  pairedRuntimeBrowserClientHostId,
  pairedRuntimeBrowserClientHostsPage
} from '../../../browser/client-hosts/lifecycle/paired-runtime-browser-client-host-state'
import { withExactEnvironmentLookups } from '#shared/remote-runtime/host-store/runtime-environment-exact-lookups'
import { callRuntimeEnvironment } from '../requests/runtime-environment-transport-routing'
import { relayedCallPreparation } from './relayed-call-preparation'
import type { MobileDesktopRelayHosts } from '../../mobile-desktop-relay/mobile-desktop-relay-hosts'
import {
  getWslHostService,
  onWslHostStatusesChanged
} from '../../../wsl/host-lifecycle/wsl-host-service-instance'
import { getRuntimeEnvironmentRegistryRoot } from '../catalog/runtime-environment-registry-root'
import { getActiveTeamCapabilities } from '../../../orca-profiles/cloud-auth/active-team-capabilities'
import type { RemoteServerPolicySettingsReader } from '../../../updater/releases/remote-server-release-policy'
import { createPairedServerRelayHosts } from './paired-server-relay-hosts'
import {
  findRelayableEnvironment,
  listRelayableEnvironments
} from './relayable-runtime-environments'
import { sshTargetIdSharedWithClients } from '../../../ssh/targets/ssh-client-sharing'

let rewriteStatusResultFn: ((result: Record<string, unknown>) => boolean) | null = null
let rewriteUpdaterStatusResultFn: ((result: Record<string, unknown>) => boolean) | null = null

const retirementListeners = new Set<(environmentId: string) => void>()

export function retireMobileDesktopRelayEnvironment(environmentId: string): void {
  for (const listener of retirementListeners) {
    listener(environmentId)
  }
}

/** Relay requests use exact saved environment IDs. */
export function createRuntimeEnvironmentMobileRelayHosts(
  getSettingsReader: () => RemoteServerPolicySettingsReader | null | undefined,
  prepareBrowserHost?: MobileDesktopRelayHosts['prepareBrowserHost']
): MobileDesktopRelayHosts {
  const userDataPath = getRuntimeEnvironmentRegistryRoot()
  return {
    ...createPairedServerRelayHosts({
      userDataPath,
      listRelayable: () => listRelayableEnvironments(userDataPath),
      findRelayable: (environmentId) => findRelayableEnvironment(userDataPath, environmentId),
      // A WSL host's reach (hidden, stopped, ready) is part of its listing too.
      onReachChanged: (listener) =>
        onWslHostStatusesChanged(() => {
          for (const status of getWslHostService()?.getStatuses() ?? []) {
            if (status.state !== 'ready') {
              listener({ environmentId: status.environmentId, inContact: false })
            }
          }
          listener()
        })
    }),
    // A WSL listing carries its reach; any other server's is null, and a hidden host is not listed.
    relaysClientsTo: async (environmentId) => {
      const entry = await findRelayableEnvironment(userDataPath, environmentId)
      return (
        entry !== undefined &&
        (entry.reach !== null || sshTargetIdSharedWithClients(entry.environment) !== null)
      )
    },
    // The relayed client decides which server versions it supports.
    call: (host, method, params, options) =>
      withExactEnvironmentLookups(() =>
        callRuntimeEnvironment(
          userDataPath,
          host.environmentId,
          method,
          params,
          options?.timeoutMs,
          options?.expected?.pairingRevision,
          undefined,
          {
            relayed: true,
            preparation: relayedCallPreparation({ audience: options?.audience }),
            ...(options?.background ? { background: true } : {}),
            ...(options?.signal ? { signal: options.signal } : {}),
            ...(options?.expected?.runtimeId
              ? { expectedEnvironmentRuntimeId: options.expected.runtimeId }
              : {})
          }
        )
      ),
    enforceUpdaterPolicy: async ({ host, method, params, signal }) => {
      const { dispatchRemoteServerUpdaterPolicy } =
        await import('../connectivity/remote-server-updater-policy-gate')
      return dispatchRemoteServerUpdaterPolicy({
        userDataPath,
        environmentId: host.environmentId,
        runtimeId: null,
        expectedPairingRevision: host.pairingRevision,
        method,
        params,
        settingsReader: getSettingsReader(),
        signal
      })
    },
    prepareRelayedStatus: async () => {
      if (getActiveTeamCapabilities()?.teamPolicy !== undefined && !rewriteStatusResultFn) {
        const mod = await import('../../../updater/releases/remote-server-release-policy')
        rewriteStatusResultFn = mod.rewriteStatusResultWithClientPolicy
        rewriteUpdaterStatusResultFn = mod.rewriteUpdaterStatusResultWithClientPolicy
      }
    },
    rewriteRelayedStatus: (result) =>
      getActiveTeamCapabilities()?.teamPolicy !== undefined && rewriteStatusResultFn !== null
        ? rewriteStatusResultFn(result)
        : false,
    rewriteRelayedUpdaterStatus: (result) =>
      getActiveTeamCapabilities()?.teamPolicy !== undefined && rewriteUpdaterStatusResultFn !== null
        ? rewriteUpdaterStatusResultFn(result)
        : false,
    hostsBrowserPage: pairedRuntimeBrowserClientHostsPage,
    browserHostClientId: pairedRuntimeBrowserClientHostId,
    prepareBrowserHost,
    onEnvironmentRetired: (listener) => {
      retirementListeners.add(listener)
      return () => retirementListeners.delete(listener)
    }
  }
}
