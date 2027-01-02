// Two real servers: a phone paired only with a headless hub reaches a server the hub saved, through
// the hub, until the hub removes it; the hub's own WSL-host entries are never offered or reached.
import '../../runtime/rpc/dispatch/testing/unused-default-rpc-methods.test-fixture'
import '#shared/remote-runtime/host-store/environment-store-worker-test-fixture'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setAppEnvironment } from '#shared/app-lifecycle/app-environment'
import {
  addEnvironmentFromPairingCode,
  removeEnvironment,
  updateEnvironmentFromPairingCode
} from '#shared/remote-runtime/host-store/runtime-environment-store'
import { encodePairingOffer, parsePairingCode } from '#shared/remote-runtime/pairing/pairing'
import { addWslHostEnvironment } from '#shared/remote-runtime/host-store/runtime-environment-wsl-host-store'
import { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { STATUS_METHODS } from '../../runtime/rpc/methods/host-management/status'
import { NOTIFICATION_METHODS } from '../../runtime/rpc/methods/notifications/notifications'
import { PAIRING_METHODS } from '../../runtime/rpc/methods/pairing/pairing'
import { OrcaRuntimeRpcServer } from '../../runtime/rpc/server/runtime-rpc'
import { connectPhone } from '../../runtime/mobile-desktop-relay/mobile-desktop-relay-phone.test-fixture'
import {
  closeRemoteRuntimeRequestConnection,
  getRuntimeEnvironmentStatusSnapshot
} from '../../runtime/environments/connections/runtime-environment-request-connections'
import { createPairedServerRelayHosts } from '../../runtime/environments/mobile-relay/paired-server-relay-hosts'
import { createOrcadRelayHosts } from './orcad-relay-hosts'
import type { HeadlessHostPhones } from './orcad-server-notifications'
import { WslHostPhoneGate } from '../../wsl/host-lifecycle/connecting/wsl-host-phone-reach'
import { setWslHostPhoneGate } from '../../wsl/host-lifecycle/wsl-host-service-instance'
import { syncDelegatedPhoneGrants } from '../../runtime/mobile-desktop-relay/delegated-phone-grants'
import { DELEGATED_MOBILE_DEVICE_SYNC_METHOD } from '#shared/remote-runtime/pairing/delegated-mobile-device-contract'

const hubData = mkdtempSync(join(tmpdir(), 'orcad-relay-hub-'))
setAppEnvironment({
  getPath: () => hubData,
  getAppPath: () => hubData,
  getVersion: () => '0.0.0',
  isPackaged: () => false,
  onWillQuit: () => {},
  exit: () => {},
  getAppMetrics: () => []
})

describe('a headless hub relays its phones to the servers it saved', () => {
  const cleanups: (() => Promise<void> | void)[] = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) {
      await cleanup()
    }
  })

  async function startServer(
    userDataPath = mkdtempSync(join(tmpdir(), 'orcad-relay-server-')),
    wsPort = 0
  ) {
    const server = new OrcaRuntimeRpcServer({
      runtime: new OrcaRuntimeService(),
      userDataPath,
      methods: [...STATUS_METHODS, ...PAIRING_METHODS, ...NOTIFICATION_METHODS],
      enableWebSocket: true,
      wsPort
    })
    await server.start()
    cleanups.push(() => server.stop())
    return server
  }

  async function startHub(phones?: HeadlessHostPhones) {
    const server = await startServer()
    const hub = await startServer()
    const offer = server.createPairingOffer({ address: '127.0.0.1', name: 'Hub', scope: 'runtime' })
    if (!offer.available) {
      throw new Error('pairing unavailable')
    }
    const registry = mkdtempSync(join(tmpdir(), 'orcad-relay-registry-'))
    const saved = await addEnvironmentFromPairingCode(registry, {
      name: 'Build box',
      pairingCode: offer.pairingUrl
    })
    // As on a desktop, a WSL host entry names a distro the hub itself would have to run.
    await addWslHostEnvironment(registry, {
      id: 'wsl:ubuntu',
      name: 'Ubuntu (WSL)',
      pairingCode: encodePairingOffer({
        v: 2,
        endpoint: 'ws://127.0.0.1:41000',
        publicKeyB64: Buffer.alloc(32, 1).toString('base64'),
        deviceToken: 'device-token',
        pairedDeviceId: 'paired-client'
      }),
      record: { kind: 'wsl', distro: 'Ubuntu', localPort: 41000, remotePort: 6768 }
    })
    const relayHosts = createOrcadRelayHosts(registry, phones)
    cleanups.push(relayHosts.stop, () => closeRemoteRuntimeRequestConnection(saved.id))
    hub.setMobileDesktopRelayHosts(relayHosts.hosts)
    cleanups.push(() => hub.setMobileDesktopRelayHosts(null))
    return { server, hub, registry, relayHosts, environmentId: saved.id }
  }

  it('answers a phone from the saved server, and stops once the hub removes it', async () => {
    const { server, hub, registry, environmentId } = await startHub()
    const phone = await connectPhone(hub, 'Pixel', cleanups)
    phone.send('first', 'status.get', {}, `runtime:${environmentId}`)
    expect(await phone.next('first')).toMatchObject({
      ok: true,
      result: { runtimeId: server['parts'].dispatcher['runtime'].parts.host.getRuntimeId() }
    })

    await removeEnvironment(registry, environmentId)
    await vi.waitFor(
      async () => {
        const id = `after-${Math.random()}`
        phone.send(id, 'status.get', {}, `runtime:${environmentId}`)
        expect(await phone.next(id)).toMatchObject({
          ok: false,
          error: { code: 'remote_runtime_unavailable' }
        })
      },
      { timeout: 15_000 }
    )
    // Nor does the hub keep the removed pairing verified and connected.
    await vi.waitFor(() => expect(getRuntimeEnvironmentStatusSnapshot(environmentId)).toBeNull())
  })

  it('tells its phones once about each alert, also one raised while the connection was down', async () => {
    const told: string[] = []
    const { server, environmentId } = await startHub({
      notifications: {
        dispatch: (event) =>
          void (
            event.type === 'notification' && told.push(`${event.executionHost} ${event.title}`)
          ),
        dismiss: () => {}
      },
      readNotificationSettings: () => undefined
    })
    const alerts = server['parts'].dispatcher['runtime'].parts.events.mobileNotifications
    const raise = (title: string) =>
      alerts.dispatch({ type: 'notification', source: 'agent-task-complete', title, body: '' })
    const listening = () =>
      vi.waitFor(() => expect(alerts['listeners'].size).toBe(1), { timeout: 15_000 })
    await listening()
    raise('live')
    await vi.waitFor(() => expect(told).toHaveLength(1))

    server.getMobileSocketWiring()?.closeSockets(() => true)
    await vi.waitFor(() => expect(alerts['listeners'].size).toBe(0))
    raise('missed')
    await listening()
    raise('after')
    await vi.waitFor(() => expect(told).toHaveLength(3), { timeout: 5_000 })
    expect(told).toEqual(['live', 'missed', 'after'].map((t) => `runtime:${environmentId} ${t}`))
  })

  it('relays no paired desktop/web client to a server that is not a shared SSH host', async () => {
    const { hub, environmentId } = await startHub()
    const laptop = await connectPhone(hub, 'Laptop', cleanups, { scope: 'runtime' })
    laptop.send('relayed', 'status.get', {}, `runtime:${environmentId}`)
    expect(await laptop.next('relayed')).toMatchObject({
      ok: false,
      error: { code: 'forbidden' }
    })
  })

  it('never offers or resolves a WSL host entry', async () => {
    const { relayHosts, environmentId } = await startHub()
    const { hosts } = relayHosts
    expect((await hosts.list()).environments.map((environment) => environment.id)).toEqual([
      environmentId
    ])
    expect(await hosts.resolve('wsl:ubuntu')).toBeNull()
    // Not even where the shared lookup would let a phone reach it.
    cleanups.push(() => setWslHostPhoneGate(null))
    setWslHostPhoneGate(
      new WslHostPhoneGate({
        statuses: () => [{ environmentId: 'wsl:ubuntu', state: 'ready' }],
        records: () => [{ environmentId: 'wsl:ubuntu', distro: 'Ubuntu' }],
        connector: { get: () => null, reachability: async () => 'unreachable' },
        isEnabled: () => true,
        hasServerFiles: () => true
      })
    )
    expect(await hosts.resolve('wsl:ubuntu')).toBeNull()
  })

  it('never calls or syncs phones to a server named like a removed one', async () => {
    const namesakeServer = await startServer()
    const offer = namesakeServer.createPairingOffer({
      address: '127.0.0.1',
      name: 'Hub',
      scope: 'runtime'
    })
    if (!offer.available) {
      throw new Error('pairing unavailable')
    }
    const registry = mkdtempSync(join(tmpdir(), 'orcad-relay-registry-'))
    const goneId = 'gone-server-id'
    const namesake = await addEnvironmentFromPairingCode(registry, {
      name: goneId,
      pairingCode: offer.pairingUrl
    })
    cleanups.push(() => closeRemoteRuntimeRequestConnection(namesake.id))
    const hosts = {
      ...createPairedServerRelayHosts({
        userDataPath: registry,
        listRelayable: async () => [],
        findRelayable: async () => undefined
      }),
      hostsBrowserPage: () => false,
      onEnvironmentRetired: () => () => {}
    }
    // The link opened while the server was saved; it was removed before the sync went out.
    const host = {
      environmentId: goneId,
      fence: 'removed',
      pairing: parsePairingCode(offer.pairingUrl)!
    }
    const outcome = await syncDelegatedPhoneGrants(hosts, host, [
      { phoneKey: 'phone-1', name: 'Pixel' }
    ]).then(
      () => 'synced',
      (error: Error) => error.message
    )
    expect(outcome).toBe(`Unknown environment: ${goneId}`)
    const status = await hosts.call(host, 'status.get', undefined).then(
      () => 'answered',
      (error: Error) => error.message
    )
    expect(status).toBe(`Unknown environment: ${goneId}`)
    // Past the status check too: the sync itself never goes to the namesake.
    const sync = await hosts
      .call(host, DELEGATED_MOBILE_DEVICE_SYNC_METHOD, {
        phones: [{ phoneKey: 'phone-1', name: 'Pixel' }]
      })
      .then(
        () => 'answered',
        (error: Error) => error.message
      )
    expect(sync).toBe(`Unknown environment: ${goneId}`)
    expect(
      namesakeServer
        .getDeviceRegistry()!
        .listDevices()
        .filter((device) => device.parentDeviceId)
    ).toEqual([])
  })

  it('never sends a roster to the successor of a server paired again during the sync', async () => {
    const first = await startServer()
    const successor = await startServer()
    const offerFrom = (server: OrcaRuntimeRpcServer) => {
      const offer = server.createPairingOffer({
        address: '127.0.0.1',
        name: 'Hub',
        scope: 'runtime'
      })
      if (!offer.available) {
        throw new Error('pairing unavailable')
      }
      return offer.pairingUrl
    }
    const registry = mkdtempSync(join(tmpdir(), 'orcad-relay-registry-'))
    const saved = await addEnvironmentFromPairingCode(registry, {
      name: 'Build box',
      pairingCode: offerFrom(first)
    })
    cleanups.push(() => closeRemoteRuntimeRequestConnection(saved.id))
    const hosts = {
      ...createPairedServerRelayHosts({
        userDataPath: registry,
        listRelayable: async () => [],
        findRelayable: async (id) =>
          id === saved.id ? { environment: saved, reach: null } : undefined
      }),
      hostsBrowserPage: () => false,
      onEnvironmentRetired: () => () => {}
    }
    const host = (await hosts.resolve(saved.id))!
    const outcome = await syncDelegatedPhoneGrants(
      hosts,
      host,
      [{ phoneKey: 'phone-1', name: 'Pixel' }],
      // The same saved id paired again, to another server, while the sync's bookkeeping ran.
      async () =>
        void (await updateEnvironmentFromPairingCode(registry, saved.id, {
          pairingCode: offerFrom(successor)
        }))
    ).then(
      () => 'synced',
      (error: Error) => error.message
    )
    expect(outcome).not.toBe('synced')
    const children = (server: OrcaRuntimeRpcServer) =>
      server
        .getDeviceRegistry()!
        .listDevices()
        .filter((device) => device.parentDeviceId)
    expect(children(successor)).toEqual([])
    expect(children(first)).toEqual([])
  })
})
