/**
 * 曲库播放的运行时契约（曲库窗口 ↔ 桌宠窗口）。
 *
 * 播放引擎常驻桌宠窗口，曲库窗口只发命令、收状态；两边都用这里的事件名与
 * 解析函数，避免把未经校验的 IPC payload 直接塞进音频引擎。
 */
import type { MutableRefObject } from 'react'
import type { MusicMood } from './music'
import { musicErrorMessage } from './musicLibrary'

export type LocalMusicStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'error'

/** 播放模式：顺序播放、单曲循环、列表循环、随机播放。 */
export type PlaybackMode = 'sequential' | 'repeat-one' | 'repeat-all' | 'shuffle'

export const DEFAULT_PLAYBACK_MODE: PlaybackMode = 'sequential'

/** 点击模式按钮时的轮换顺序。 */
export const PLAYBACK_MODES: PlaybackMode[] = ['sequential', 'repeat-one', 'repeat-all', 'shuffle']

/** 非法/缺失的输入按顺序播放处理（旧记录迁移也走这里）。 */
export function parsePlaybackMode(value: unknown): PlaybackMode {
  return PLAYBACK_MODES.find((mode) => mode === value) ?? DEFAULT_PLAYBACK_MODE
}

export function nextPlaybackMode(mode: PlaybackMode): PlaybackMode {
  const index = PLAYBACK_MODES.indexOf(mode)
  return PLAYBACK_MODES[(index + 1) % PLAYBACK_MODES.length] ?? DEFAULT_PLAYBACK_MODE
}

export function playbackModeLabel(mode: PlaybackMode): string {
  switch (mode) {
    case 'repeat-one':
      return '单曲循环'
    case 'repeat-all':
      return '列表循环'
    case 'shuffle':
      return '随机播放'
    default:
      return '顺序播放'
  }
}

/**
 * 按播放模式推进到目标曲目下标。
 *
 * - 没有当前曲目（或当前曲目已不在曲库）时从第一首开始；
 * - 上一首在第一首时保持第一首，不按模式回绕；
 * - 顺序播放最后一首没有下一首（返回 null），循环模式回绕到第一首；
 * - 随机播放从其余曲目里抽一首，只有一首时仍落在这一首。
 *
 * 播放器与语音口令共用这一套推进规则，避免两边对“下一首”的理解漂移。
 */
export function nextTrackIndex(
  mode: PlaybackMode,
  index: number,
  count: number,
  direction: 1 | -1,
  random: () => number = Math.random,
): number | null {
  if (count <= 0) return null
  if (index < 0 || index >= count) return 0
  if (direction < 0) return Math.max(0, index - 1)
  if (mode === 'shuffle') {
    if (count === 1) return 0
    const pick = Math.min(count - 2, Math.floor(random() * (count - 1)))
    return pick >= index ? pick + 1 : pick
  }
  if (index + 1 < count) return index + 1
  return mode === 'sequential' ? null : 0
}

export interface LocalMusicState {
  status: LocalMusicStatus
  trackId: string | null
  trackName: string
  positionSec: number
  durationSec: number
  volume: number
  bpm: number
  mood: MusicMood | null
  mode: PlaybackMode
  error: string
}

/** 交给 `SvgSprite` 的本地音乐快照：状态用 React state，20Hz 数据留在 ref。 */
export interface LocalMusicSense {
  active: boolean
  mood: MusicMood | null
  energy: MutableRefObject<number>
  bass: MutableRefObject<number>
  bpm: MutableRefObject<number>
  beatAt: MutableRefObject<number>
  nextBeatMs: MutableRefObject<number>
}

export type LocalMusicCommand =
  | { type: 'play' }
  | { type: 'playTrack'; id: string }
  | { type: 'resume' }
  | { type: 'pause' }
  | { type: 'toggle' }
  | { type: 'stop' }
  | { type: 'next' }
  | { type: 'previous' }
  | { type: 'seek'; position: number }
  | { type: 'volume'; volume: number }
  | { type: 'setMode'; mode: PlaybackMode }
  | { type: 'requestState' }

export const MUSIC_COMMAND_EVENT = 'qiling-music-command'
export const MUSIC_STATE_EVENT = 'qiling-music-state'
export const MUSIC_PROGRESS_EVENT = 'qiling-music-progress'
export const MUSIC_DOWNLOAD_EVENT = 'qiling-music-download'

export const PLAYER_STORAGE_KEY = 'qiling.music.player'

export interface StoredPlayerState {
  version: 1
  currentId: string | null
  volume: number
  mode: PlaybackMode
}

export const DEFAULT_MUSIC_VOLUME = 0.8

export function clampVolume(value: unknown): number {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_MUSIC_VOLUME
  return Math.max(0, Math.min(1, numeric))
}

export function defaultLocalMusicState(
  volume = DEFAULT_MUSIC_VOLUME,
  mode: PlaybackMode = DEFAULT_PLAYBACK_MODE,
): LocalMusicState {
  return {
    status: 'idle',
    trackId: null,
    trackName: '',
    positionSec: 0,
    durationSec: 0,
    volume,
    bpm: 0,
    mood: null,
    mode,
    error: '',
  }
}

const STATUSES: LocalMusicStatus[] = ['idle', 'loading', 'playing', 'paused', 'error']

export function parseLocalMusicState(value: unknown): LocalMusicState | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const status = STATUSES.find((item) => item === record.status)
  if (!status) return null
  const mood =
    record.mood === 'calm' || record.mood === 'groove' || record.mood === 'intense'
      ? record.mood
      : null
  const number = (input: unknown, fallback = 0): number =>
    typeof input === 'number' && Number.isFinite(input) ? input : fallback
  return {
    status,
    trackId: typeof record.trackId === 'string' && record.trackId ? record.trackId : null,
    trackName: typeof record.trackName === 'string' ? record.trackName : '',
    positionSec: Math.max(0, number(record.positionSec)),
    durationSec: Math.max(0, number(record.durationSec)),
    volume: clampVolume(record.volume),
    bpm: Math.max(0, number(record.bpm)),
    mood,
    mode: parsePlaybackMode(record.mode),
    error: typeof record.error === 'string' ? record.error : '',
  }
}

export function parseLocalMusicCommand(value: unknown): LocalMusicCommand | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  switch (record.type) {
    case 'play':
    case 'resume':
    case 'pause':
    case 'toggle':
    case 'stop':
    case 'next':
    case 'previous':
    case 'requestState':
      return { type: record.type }
    case 'playTrack':
      return typeof record.id === 'string' && record.id
        ? { type: 'playTrack', id: record.id }
        : null
    case 'seek': {
      const position = record.position
      return typeof position === 'number' && Number.isFinite(position)
        ? { type: 'seek', position: Math.max(0, position) }
        : null
    }
    case 'volume': {
      const volume = record.volume
      return typeof volume === 'number' && Number.isFinite(volume)
        ? { type: 'volume', volume: clampVolume(volume) }
        : null
    }
    case 'setMode': {
      const mode = PLAYBACK_MODES.find((item) => item === record.mode)
      return mode ? { type: 'setMode', mode } : null
    }
    default:
      return null
  }
}

function storage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage
  } catch {
    return null
  }
}

export function loadPlayerState(): StoredPlayerState {
  const store = storage()
  const fallback: StoredPlayerState = {
    version: 1,
    currentId: null,
    volume: DEFAULT_MUSIC_VOLUME,
    mode: DEFAULT_PLAYBACK_MODE,
  }
  if (!store) return fallback
  try {
    const raw = store.getItem(PLAYER_STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<StoredPlayerState>
    return {
      version: 1,
      currentId: typeof parsed.currentId === 'string' && parsed.currentId ? parsed.currentId : null,
      volume: clampVolume(parsed.volume),
      mode: parsePlaybackMode(parsed.mode),
    }
  } catch {
    return fallback
  }
}

export function savePlayerState(state: StoredPlayerState): void {
  const store = storage()
  if (!store) return
  try {
    store.setItem(
      PLAYER_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        currentId: typeof state.currentId === 'string' && state.currentId ? state.currentId : null,
        volume: clampVolume(state.volume),
        mode: parsePlaybackMode(state.mode),
      }),
    )
  } catch {
    // 隐私模式/配额不足时保留内存里的状态即可。
  }
}

export function formatClock(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0
  const hours = Math.floor(safe / 3600)
  const minutes = Math.floor((safe % 3600) / 60)
  const rest = safe % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${minutes}:${pad(rest)}`
}

export function localMusicErrorMessage(reason: unknown): string {
  return musicErrorMessage(reason)
}