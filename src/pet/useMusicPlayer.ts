/**
 * 曲库窗口与设定页共用的播放状态桥。
 *
 * 状态来自桌宠窗口 `LocalMusicPlayer` 的 BroadcastChannel；命令仍走
 * `qiling-music-command` 给桌宠窗口处理。
 */
import { useCallback, useEffect, useState } from 'react'
import { emit } from '@tauri-apps/api/event'
import { inTauri } from './sync'
import {
  MUSIC_COMMAND_EVENT,
  MUSIC_DOWNLOAD_EVENT,
  MUSIC_PROGRESS_EVENT,
  MUSIC_STATE_EVENT,
  defaultLocalMusicState,
  loadPlayerState,
  parseLocalMusicState,
  type LocalMusicCommand,
  type LocalMusicState,
} from './localMusic'
import { subscribeMusicPlayerEvents } from './musicBroadcast'

export interface MusicDownload {
  trackId: string
  received: number
  total: number
  done: boolean
}

export interface MusicPlayerBridge {
  state: LocalMusicState
  download: MusicDownload | null
  /** 是否已经收到过桌宠窗口的响应。 */
  connected: boolean
  requestState: () => void
  send: (command: LocalMusicCommand) => void
}

function parseDownload(value: unknown): MusicDownload | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (typeof record.trackId !== 'string' || !record.trackId) return null
  const number = (input: unknown): number =>
    typeof input === 'number' && Number.isFinite(input) && input > 0 ? input : 0
  return {
    trackId: record.trackId,
    received: number(record.received),
    total: number(record.total),
    done: record.done === true,
  }
}

/** 向桌宠窗口里的播放引擎发送命令（不订阅状态，适合曲库等轻量页面）。 */
export function sendMusicCommand(command: LocalMusicCommand): void {
  if (!inTauri()) return
  void emit(MUSIC_COMMAND_EVENT, command).catch(() => {})
}

export function useMusicPlayer(options: {
  enabled: boolean
  /** 设定页只需要状态，不需要进度条的高频更新。 */
  progress?: boolean
}): MusicPlayerBridge {
  const native = options.enabled && inTauri()
  const wantProgress = options.progress !== false
  const [state, setState] = useState<LocalMusicState>(() => {
    const stored = loadPlayerState()
    return defaultLocalMusicState(stored.volume, stored.mode)
  })
  const [download, setDownload] = useState<MusicDownload | null>(null)
  const [connected, setConnected] = useState(false)

  const send = useCallback(
    (command: LocalMusicCommand) => {
      if (!native) return
      void emit(MUSIC_COMMAND_EVENT, command).catch(() => {})
    },
    [native],
  )
  const requestState = useCallback(() => {
    send({ type: 'requestState' })
  }, [send])

  useEffect(() => {
    if (!native) return
    let alive = true
    let retry = 0
    const mark = () => {
      if (alive) setConnected(true)
    }

    const stopBus = subscribeMusicPlayerEvents((event, payload) => {
      if (!alive) return
      if (event === MUSIC_STATE_EVENT) {
        const next = parseLocalMusicState(payload)
        if (next) {
          setState(next)
          if (next.status === 'error' || next.status === 'idle') setDownload(null)
          mark()
        }
        return
      }
      if (event === MUSIC_PROGRESS_EVENT) {
        if (!wantProgress) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        const record = payload as { positionSec?: unknown } | null
        const position = record?.positionSec
        if (typeof position === 'number' && Number.isFinite(position)) {
          setState((current) => ({ ...current, positionSec: Math.max(0, position) }))
          mark()
        }
        return
      }
      if (event === MUSIC_DOWNLOAD_EVENT) {
        const next = parseDownload(payload)
        if (next) {
          setDownload(next.done ? null : next)
          mark()
        }
      }
    })

    requestState()
    retry = window.setTimeout(() => {
      if (alive) requestState()
    }, 1_500)

    const onFocus = () => {
      if (document.visibilityState === 'hidden') return
      requestState()
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') requestState()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      window.clearTimeout(retry)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisible)
      stopBus()
    }
  }, [native, wantProgress, requestState])

  return { state, download, connected, requestState, send }
}