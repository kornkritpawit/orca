import { forgetManagedOrcadAutomaticFailures } from '../../../managed-server/lifecycle/orcad-managed-loaded-state'
import { setManagedOrcadPairingRepairedListener } from '../../../managed-server/lifecycle/orcad-managed-pairing-repaired-listener'
import { setSharedControlSshTunnelPreparation } from '../connections/runtime-environment-shared-control-policy'
import { setRefusedPairingHandlers } from '../pairing/runtime-environment-pairing-refusal-registry'

/** Lets the control connections of SSH hosts' servers bring back a dropped tunnel or a refused
 *  pairing on their own, with no window or client asking. */
export function installManagedServerRecovery(
  getUserDataPath: () => string,
  retireTransports: (environmentId: string) => void | Promise<void>
): void {
  setManagedOrcadPairingRepairedListener(retireTransports)
  setRefusedPairingHandlers({
    recover: async (environmentId) => {
      const { recoverRefusedManagedPairing } =
        await import('../pairing/runtime-environment-managed-pairing-refusal')
      return await recoverRefusedManagedPairing(getUserDataPath(), environmentId)
    },
    sharedControl: async (environmentId, refusedPairingKey) => {
      const { handleManagedSharedControlRefusal } =
        await import('../pairing/runtime-environment-managed-pairing-refusal')
      return await handleManagedSharedControlRefusal(
        getUserDataPath(),
        environmentId,
        refusedPairingKey
      )
    },
    connectRequested: (environmentId) =>
      forgetManagedOrcadAutomaticFailures(getUserDataPath(), environmentId)
  })
  setSharedControlSshTunnelPreparation(async (environmentId) => {
    const { reopenSshTunnelBeforeControlDial } =
      await import('./runtime-environment-control-tunnel')
    await reopenSshTunnelBeforeControlDial(getUserDataPath(), environmentId)
  })
}
