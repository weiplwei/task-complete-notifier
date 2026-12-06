import z from '@deepseek-ai/schemastery'
import { createRequire } from 'node:module'

export const name = 'task-complete-notifier'
export const inject = ['webServer']

export const Config = z.object({
  systemNotification: z.boolean().default(true).volatile(),
  voiceAnnouncement: z.boolean().default(true).volatile(),
  notificationText: z.string().default('任务已完成').volatile(),
  speechText: z.string().default('任务已完成').volatile(),
  voiceRate: z.number().step(1).min(-10).max(10).default(0).volatile(),
  voiceVolume: z.number().step(1).min(0).max(100).default(100).volatile(),
  includeSubagents: z.boolean().default(false).volatile(),
  interactionAlerts: z.boolean().default(true).volatile(),
  interactionText: z.string().default('任务需要你的选择或确认，请回来处理').volatile(),
  failureAlerts: z.boolean().default(true).volatile(),
  failureText: z.string().default('任务失败了，快回来看看').volatile(),
  announcementsEnabled: z.boolean().default(true).volatile(),
  sessionScope: z.string().default('all').volatile(),
})

const MAX_TEXT_LENGTH = 200
const INTERACTION_DEDUPE_MS = 10 * 60 * 1000

function text(value, fallback) {
  const normalized = typeof value === 'string' ? value.trim() : ''
  return (normalized || fallback).slice(0, MAX_TEXT_LENGTH)
}

function integer(value, fallback, minimum, maximum, key) {
  const normalized = value ?? fallback
  if (!Number.isInteger(normalized) || normalized < minimum || normalized > maximum) {
    throw new Error(`${name}: ${key} must be an integer from ${minimum} through ${maximum}`)
  }
  return normalized
}

/** Read both Cordis volatile references and plain values used by isolated tests. */
function option(config, key, fallback) {
  const field = config?.[key]
  const value = field && typeof field.get === 'function' ? field.get() : field
  return value ?? fallback
}

let ElectronNotification
try {
  // Available in the Desktop Host; plain Node and Web profiles fall back to SSE.
  ElectronNotification = createRequire(import.meta.url)('electron').Notification
} catch {}

function showDesktopNotification(notificationText) {
  if (!ElectronNotification) return false
  try {
    const notification = new ElectronNotification({
      title: 'DeepSeek Harness',
      body: notificationText,
      silent: true,
    })
    notification.show()
    return true
  } catch (error) {
    console.warn('[task-complete-notifier] Desktop notification failed:', error)
    return false
  }
}

export function apply(ctx, rawConfig = {}) {
  const config = rawConfig ?? {}
  const clients = new Set()
  const lastAnnouncedTurn = new WeakMap()
  const recentInteractions = new Map()

  // Floating-button scope tracking: remember the session the user engaged with
  // most recently (any non-completion activity marks it current). The key is a
  // WeakMap-stable id so session objects can be compared without holding them.
  const sessionKeys = new WeakMap()
  let currentSessionKey = ''
  let sessionCounter = 0
  function sessionKey(session) {
    if (!session) return ''
    let key = sessionKeys.get(session)
    if (!key) {
      key = `s${++sessionCounter}`
      sessionKeys.set(session, key)
    }
    return key
  }

  ctx.effect(() => {
    const disposeRoute = ctx.webServer.register({
      kind: 'exact',
      path: '/api/task-complete-notifier/events',
      handler(request, response) {
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        response.flushHeaders?.()
        response.write('retry: 2000\n\n')
        clients.add(response)

        const keepalive = setInterval(() => {
          try {
            response.write(`: keepalive ${Date.now()}\n\n`)
          } catch {
            cleanup()
          }
        }, 15000)
        const cleanup = () => {
          clearInterval(keepalive)
          clients.delete(response)
        }
        request.once('close', cleanup)
        response.once('close', cleanup)
        response.once('error', cleanup)
      },
    })

    return () => {
      disposeRoute()
      for (const response of clients) {
        try {
          response.end()
        } catch {}
      }
      clients.clear()
    }
  }, 'task-complete-notifier: browser event stream')

  /** Push a small, non-sensitive reminder to the connected DSH browser UI. */
  function announce(notificationText, speechText, requireInteraction = false, kind = 'done') {
    // The floating button's master switch mutes everything without losing settings.
    if (option(config, 'announcementsEnabled', true) === false) return false
    const systemNotification = option(config, 'systemNotification', true) !== false
    const voiceAnnouncement = option(config, 'voiceAnnouncement', true) !== false
    if (!systemNotification && !voiceAnnouncement) return false

    const desktopNotification = systemNotification && showDesktopNotification(notificationText)
    const payload = {
      // Desktop uses the native Electron notification; Web uses browser Notification.
      systemNotification: systemNotification && !desktopNotification,
      desktopNotification,
      voiceAnnouncement,
      notificationText,
      speechText,
      voiceRate: integer(option(config, 'voiceRate', 0), 0, -10, 10, 'voiceRate'),
      voiceVolume: integer(option(config, 'voiceVolume', 100), 100, 0, 100, 'voiceVolume'),
      requireInteraction,
      kind,
    }
    const packet = `event: reminder\ndata: ${JSON.stringify(payload)}\n\n`
    for (const response of [...clients]) {
      try {
        response.write(packet)
      } catch {
        clients.delete(response)
      }
    }
    return clients.size > 0 || desktopNotification
  }

  ctx.on('session/event', (session, event) => {
    // Any non-completion activity marks that session as the user's current one.
    if (event?.type !== 'turn/end') {
      currentSessionKey = sessionKey(session)
      return
    }
    const reasonKind = event.data?.reason?.kind
    if (reasonKind !== 'completed' && reasonKind !== 'error' && reasonKind !== 'max-tokens') return
    const includeSubagents = option(config, 'includeSubagents', false) === true
    if (!includeSubagents && session?.header?.origin === 'subagent') return

    const turn = event.data.turn
    // Skip replays of this turn or anything older than the newest one we announced.
    const seenTurn = lastAnnouncedTurn.get(session)
    if (seenTurn !== undefined && seenTurn >= turn) return
    lastAnnouncedTurn.set(session, turn)

    // 仅当前任务: only the most recently active session announces completions.
    if (option(config, 'sessionScope', 'all') === 'current' && currentSessionKey) {
      if (sessionKey(session) !== currentSessionKey) return
    }

    // Resolve at event time so ConfigForm edits take effect without a remount.
    if (reasonKind !== 'completed') {
      // 失败播报不受 sessionScope 限制：异常需要用户立即知道。
      // (turn dedup already ran above — do NOT re-check here or the branch is dead.)
      if (option(config, 'failureAlerts', true) === false) return
      const failureText = text(option(config, 'failureText', '任务失败了，快回来看看'), '任务失败了，快回来看看')
      announce(failureText, failureText, false, 'failure')
      return
    }
    const notificationText = text(option(config, 'notificationText', '任务已完成'), '任务已完成')
    const speechText = text(option(config, 'speechText', '任务已完成'), '任务已完成')
    announce(notificationText, speechText)
  }, { global: true })

  // Running root sessions are also "current" candidates (subagents never count).
  ctx.on('agent/status', ({ agent, status } = {}) => {
    if (status !== 'running' || !agent?.session) return
    if (agent.session.header?.origin === 'subagent') return
    currentSessionKey = sessionKey(agent.session)
  }, { global: true })

  function forwardInteraction(request, next) {
    try {
      if (option(config, 'interactionAlerts', true) !== false) {
        const now = Date.now()
        for (const [key, announcedAt] of recentInteractions) {
          if (now - announcedAt > INTERACTION_DEDUPE_MS) recentInteractions.delete(key)
        }
        const agentId = request?.agent?.id ?? 'unknown'
        // A pending interaction always means the user is engaged with that session.
        currentSessionKey = sessionKey(request?.agent?.session) || currentSessionKey
        const callId = request?.callId ?? request?.wait?.callId
        const key = callId ? `${agentId}:${callId}` : `fallback:${agentId}`
        if (!recentInteractions.has(key)) {
          recentInteractions.set(key, now)
          const message = text(
            option(config, 'interactionText', '任务需要你的选择或确认，请回来处理'),
            '任务需要你的选择或确认，请回来处理',
          )
          announce(message, message, true)
        }
      }
    } catch (error) {
      console.warn(`[${name}] Interaction alert failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    // Never answer, delay, or otherwise change the original interaction.
    return next()
  }

  // These are scoped waterfalls, not broadcasts. Observe before the UI answerer
  // claims the request and short-circuits the chain, then always call next().
  ctx.on('user-questions/request', forwardInteraction, { global: true, prepend: true })
  ctx.on('approval/request', forwardInteraction, { global: true, prepend: true })
}
