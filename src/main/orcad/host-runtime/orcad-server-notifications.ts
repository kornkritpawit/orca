import { z } from 'zod'
import { AGENT_STATUS_STATES } from '#shared/agent-status/contracts/agent-status-types'
import {
  isStructuredAttentionOrigin,
  type StructuredAttentionOrigin
} from '#shared/agent-session/view/agent-session-attention'
import { toRuntimeExecutionHostId } from '#shared/execution-host/execution-host'
import { notificationDeliveryId } from '#shared/notifications/notification-delivery-id'
import { isNotificationSourceEnabled } from '#shared/notifications/notification-source-gate'
import type { NotificationSettings } from '#shared/notifications/notification-settings-types'
import { withExactEnvironmentLookups } from '#shared/remote-runtime/host-store/runtime-environment-exact-lookups'
import { lazyZodSchema } from '#shared/schema/lazy-zod-schema'
import { getRuntimeEnvironmentStatusSnapshot } from '../../runtime/environments/connections/runtime-environment-request-connections'
import { relayedCallPreparation } from '../../runtime/environments/mobile-relay/relayed-call-preparation'
import {
  callRuntimeEnvironment,
  subscribeRuntimeEnvironment
} from '../../runtime/environments/requests/runtime-environment-transport-routing'
import { onRuntimeEnvironmentStatusPublished } from '../../runtime/environments/status/runtime-environment-status-owner'
import type { RuntimeMobileNotificationController } from '../../runtime/push/notifications/runtime-mobile-notification-controller'

const FIRST_RETRY_MS = 1_000
const MAX_RETRY_MS = 60_000
const TIMEOUT_MS = 15_000

const ServerNotificationEventSchema = lazyZodSchema(() => {
  const seq = z.number().int().nonnegative()
  const optionalText = z.string().optional()
  return z.discriminatedUnion('type', [
    z.object({ type: z.literal('ready'), epoch: z.string(), seq: seq.optional() }),
    z.object({
      type: z.literal('dismiss'),
      notificationId: z.string(),
      notificationSeq: seq.optional(),
      notificationEpoch: optionalText
    }),
    z.object({
      type: z.literal('notification'),
      notificationSeq: seq,
      notificationEpoch: z.string(),
      source: z.enum(['agent-task-complete', 'terminal-bell', 'plugin']),
      title: z.string(),
      body: z.string(),
      desktopAllowed: z.boolean().optional(),
      worktreeId: optionalText,
      paneKey: optionalText,
      executionHost: optionalText,
      notificationId: optionalText,
      agentState: z.enum(AGENT_STATUS_STATES).optional(),
      agentTurnId: optionalText,
      attentionKey: optionalText,
      structuredOrigin: z
        .custom<StructuredAttentionOrigin>(isStructuredAttentionOrigin)
        .optional()
        .catch(undefined)
    })
  ])
})
const MissedNotificationsSchema = lazyZodSchema(() =>
  z.object({ notifications: z.array(z.unknown()) })
)

type ServerNotificationEvent = z.infer<typeof ServerNotificationEventSchema>
type ServerNews = Exclude<ServerNotificationEvent, { type: 'ready' }>

export type HeadlessHostPhones = {
  notifications: Pick<RuntimeMobileNotificationController, 'dispatch' | 'dismiss'>
  readNotificationSettings: () => NotificationSettings | undefined
}

/** Tells a headless host's phones what happens on the servers it relays them to. A phone registers
 *  for push only where it paired, and this host has no window watching those servers for it. */
export class OrcadServerNotifications {
  private readonly streams = new Map<string, ServerNotificationStream>()
  private readonly stopWatchingContact: () => void

  constructor(
    private readonly userDataPath: string,
    private readonly phones: HeadlessHostPhones
  ) {
    this.stopWatchingContact = onRuntimeEnvironmentStatusPublished(({ environmentId }) =>
      this.streams.get(environmentId)?.openInContact()
    )
  }

  follow(environmentId: string): void {
    let stream = this.streams.get(environmentId)
    if (!stream) {
      stream = new ServerNotificationStream(this.userDataPath, environmentId, this.phones)
      this.streams.set(environmentId, stream)
    }
    stream.follow()
  }

  /** Paired again or unlisted: the next `follow` resumes where this server's news left off. */
  pause(environmentId: string): void {
    this.streams.get(environmentId)?.pause()
  }

  forget(environmentId: string): void {
    this.pause(environmentId)
    this.streams.delete(environmentId)
  }

  stop(): void {
    this.stopWatchingContact()
    for (const environmentId of this.streams.keys()) {
      this.forget(environmentId)
    }
  }
}

class ServerNotificationStream {
  private following = false
  private open: { abort: AbortController; close?: () => void } | null = null
  /** The last news told to the phones, or where the first stream began. */
  private told: { epoch: string; seq: number } | null = null
  /** Live news that waits while what an outage missed is read. */
  private held: ServerNews[] | null = null
  private retryMs = 0
  private retryTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly userDataPath: string,
    private readonly environmentId: string,
    private readonly phones: HeadlessHostPhones
  ) {}

  follow(): void {
    this.following = true
    this.openInContact()
  }

  pause(): void {
    this.following = false
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
    this.end()
  }

  /** Only on a server that answers: its status owner decides when to dial one that is down. */
  openInContact(): void {
    if (
      this.following &&
      !this.open &&
      !this.retryTimer &&
      getRuntimeEnvironmentStatusSnapshot(this.environmentId)?.verification === 'verified'
    ) {
      void this.start()
    }
  }

  private async start(): Promise<void> {
    const open: NonNullable<typeof this.open> = { abort: new AbortController() }
    this.open = open
    const isCurrent = (): boolean => this.open === open
    const lost = (): void => {
      if (isCurrent()) {
        this.end()
        this.retryLater()
      }
    }
    try {
      const subscription = await withExactEnvironmentLookups(() =>
        subscribeRuntimeEnvironment(
          this.userDataPath,
          this.environmentId,
          'notifications.subscribe',
          { includeDesktopSuppressed: true },
          TIMEOUT_MS,
          {
            onEvent: (payload) => {
              if (!isCurrent()) {
                return
              }
              const event =
                payload.type === 'response' && payload.response.ok
                  ? ServerNotificationEventSchema.safeParse(payload.response.result)
                  : null
              if (!event) {
                lost()
              } else if (event.data?.type === 'ready') {
                void this.resume(event.data, isCurrent).catch(lost)
              } else if (event.data) {
                this.receive(event.data)
              }
            },
            onClose: lost
          },
          isCurrent,
          open.abort.signal,
          relayedCallPreparation({ background: true })
        )
      )
      if (isCurrent()) {
        open.close = subscription.close
      } else {
        subscription.close()
      }
    } catch {
      lost()
    }
  }

  private end(): void {
    const { open } = this
    this.open = null
    this.held = null
    open?.abort.abort()
    open?.close?.()
  }

  private retryLater(): void {
    this.retryMs = Math.min(Math.max(FIRST_RETRY_MS, this.retryMs * 2), MAX_RETRY_MS)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.openInContact()
    }, this.retryMs)
    this.retryTimer.unref?.()
  }

  /** `ready` opens the stream, and opens it again on each socket the control connection redials. */
  private async resume(
    ready: Extract<ServerNotificationEvent, { type: 'ready' }>,
    isCurrent: () => boolean
  ): Promise<void> {
    this.retryMs = 0
    const { told } = this
    if (!told || (ready.epoch === told.epoch && ready.seq !== undefined && ready.seq <= told.seq)) {
      // What a server announced before it was first followed is not news.
      this.told ??= ready.seq === undefined ? null : { epoch: ready.epoch, seq: ready.seq }
      return
    }
    const held: ServerNews[] = []
    this.held = held
    const response = await withExactEnvironmentLookups(() =>
      callRuntimeEnvironment(
        this.userDataPath,
        this.environmentId,
        'notifications.getMissedSince',
        { lastSeenSeq: told.seq, epoch: told.epoch, includeDesktopSuppressed: true },
        TIMEOUT_MS,
        undefined,
        undefined,
        { preparation: relayedCallPreparation({ background: true }), background: true }
      )
    )
    if (!isCurrent() || this.held !== held) {
      return
    }
    if (!response.ok) {
      throw new Error(response.error.code)
    }
    this.held = null
    const missed = MissedNotificationsSchema.parse(response.result).notifications.flatMap(
      (value) => {
        const event = ServerNotificationEventSchema.safeParse(value).data
        return event && event.type !== 'ready' ? [event] : []
      }
    )
    for (const event of withoutSettledNews([...missed, ...held])) {
      this.receive(event)
    }
  }

  private receive(event: ServerNews): void {
    if (this.held) {
      this.held.push(event)
      return
    }
    const { notificationEpoch: epoch, notificationSeq } = event
    if (epoch !== undefined && notificationSeq !== undefined) {
      if (this.told?.epoch === epoch && notificationSeq <= this.told.seq) {
        return
      }
      this.told = { epoch, seq: notificationSeq }
    }
    this.tell(event)
  }

  private tell(event: ServerNews): void {
    const executionHost = toRuntimeExecutionHostId(this.environmentId)
    if (event.type === 'dismiss') {
      this.phones.notifications.dismiss(notificationDeliveryId(event.notificationId, executionHost))
      return
    }
    // News that server relays from one of its own: no phone here can reach it.
    if (event.executionHost) {
      return
    }
    const { notificationSeq: _seq, notificationEpoch: _epoch, notificationId, ...news } = event
    const settings = this.phones.readNotificationSettings()
    this.phones.notifications.dispatch({
      ...news,
      executionHost,
      ...(notificationId
        ? { notificationId: notificationDeliveryId(notificationId, executionHost) }
        : {}),
      // Cooldowns compare it with this host's own news, so never by the server's clock.
      emittedAt: Date.now(),
      desktopAllowed:
        event.desktopAllowed !== false &&
        (!settings || isNotificationSourceEnabled(settings, event.source, event.agentState))
    })
  }
}

/** An alert already read by the time an outage ends would only flash on the phone. */
function withoutSettledNews(events: readonly ServerNews[]): ServerNews[] {
  const settled = new Set<string>()
  return events
    .toReversed()
    .filter((event) => {
      if (event.type === 'dismiss') {
        settled.add(event.notificationId)
        return true
      }
      return !event.notificationId || !settled.has(event.notificationId)
    })
    .toReversed()
}
