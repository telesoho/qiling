import { beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_PLAYBACK_MODE,
  PLAYBACK_MODES,
  PLAYER_STORAGE_KEY,
  clampVolume,
  defaultLocalMusicState,
  formatClock,
  loadPlayerState,
  nextPlaybackMode,
  nextTrackIndex,
  parseLocalMusicCommand,
  parseLocalMusicState,
  parsePlaybackMode,
  playbackModeLabel,
  savePlayerState,
} from './localMusic'

const memory = () => {
  const store = new Map<string, string>()
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
    clear: () => store.clear(),
    key: () => null,
    get length() {
      return store.size
    },
  }
}

describe('曲库播放契约', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { value: memory(), configurable: true })
  })

  it('parses a state payload and rejects unknown statuses', () => {
    const state = parseLocalMusicState({
      status: 'playing',
      trackId: 'song-1',
      trackName: '歌',
      positionSec: 12,
      durationSec: 180,
      volume: 0.4,
      bpm: 120,
      mood: 'groove',
      mode: 'repeat-one',
      error: '',
    })
    expect(state?.status).toBe('playing')
    expect(state?.mood).toBe('groove')
    expect(state?.volume).toBeCloseTo(0.4)
    expect(state?.mode).toBe('repeat-one')
    expect(parseLocalMusicState({ status: 'dancing' })).toBeNull()
    expect(parseLocalMusicState(null)).toBeNull()
  })

  it('parses commands and clamps user values', () => {
    expect(parseLocalMusicCommand({ type: 'play' })).toEqual({ type: 'play' })
    expect(parseLocalMusicCommand({ type: 'playTrack', id: 'a' })).toEqual({
      type: 'playTrack',
      id: 'a',
    })
    expect(parseLocalMusicCommand({ type: 'playTrack' })).toBeNull()
    expect(parseLocalMusicCommand({ type: 'seek', position: -3 })).toEqual({
      type: 'seek',
      position: 0,
    })
    expect(parseLocalMusicCommand({ type: 'volume', volume: 2 })).toEqual({
      type: 'volume',
      volume: 1,
    })
    expect(parseLocalMusicCommand({ type: 'volume', volume: 'loud' })).toBeNull()
    expect(parseLocalMusicCommand({ type: 'setMode', mode: 'repeat-all' })).toEqual({
      type: 'setMode',
      mode: 'repeat-all',
    })
    expect(parseLocalMusicCommand({ type: 'setMode', mode: 'shuffle' })).toEqual({
      type: 'setMode',
      mode: 'shuffle',
    })
    expect(parseLocalMusicCommand({ type: 'setMode', mode: 'dance' })).toBeNull()
    expect(parseLocalMusicCommand({ type: 'setMode' })).toBeNull()
    expect(parseLocalMusicCommand({ type: 'dance' })).toBeNull()
    expect(parseLocalMusicCommand(null)).toBeNull()
  })

  it('persists and restores the last track and volume', () => {
    savePlayerState({ version: 1, currentId: 'track-1', volume: 0.3, mode: 'repeat-all' })
    const loaded = loadPlayerState()
    expect(loaded.currentId).toBe('track-1')
    expect(loaded.volume).toBeCloseTo(0.3)
    expect(loaded.mode).toBe('repeat-all')
    expect(localStorage.getItem(PLAYER_STORAGE_KEY)).toContain('track-1')
    expect(localStorage.getItem(PLAYER_STORAGE_KEY)).toContain('repeat-all')
  })

  it('falls back when the stored player state is broken', () => {
    localStorage.setItem(PLAYER_STORAGE_KEY, '{')
    expect(loadPlayerState()).toEqual({
      version: 1,
      currentId: null,
      volume: 0.8,
      mode: 'sequential',
    })
  })

  it('clamps volume into 0..1', () => {
    expect(clampVolume(-1)).toBe(0)
    expect(clampVolume(2)).toBe(1)
    expect(clampVolume('x')).toBe(0.8)
    expect(clampVolume(0.25)).toBe(0.25)
  })

  it('formats playback time', () => {
    expect(formatClock(0)).toBe('0:00')
    expect(formatClock(61)).toBe('1:01')
    expect(formatClock(3599)).toBe('59:59')
    expect(formatClock(3661)).toBe('1:01:01')
    expect(formatClock(Number.NaN)).toBe('0:00')
  })

  it('starts idle', () => {
    const state = defaultLocalMusicState()
    expect(state.status).toBe('idle')
    expect(state.trackId).toBeNull()
    expect(state.mode).toBe(DEFAULT_PLAYBACK_MODE)
    expect(state.error).toBe('')
  })

  it('旧播放器记录缺 mode 字段时按顺序播放', () => {
    localStorage.setItem(
      PLAYER_STORAGE_KEY,
      JSON.stringify({ version: 1, currentId: 'track-9', volume: 0.5 }),
    )
    const loaded = loadPlayerState()
    expect(loaded.currentId).toBe('track-9')
    expect(loaded.mode).toBe('sequential')
  })

  it('轮换播放模式并给出中文名', () => {
    expect(PLAYBACK_MODES).toEqual(['sequential', 'repeat-one', 'repeat-all', 'shuffle'])
    expect(nextPlaybackMode('sequential')).toBe('repeat-one')
    expect(nextPlaybackMode('repeat-one')).toBe('repeat-all')
    expect(nextPlaybackMode('repeat-all')).toBe('shuffle')
    expect(nextPlaybackMode('shuffle')).toBe('sequential')
    expect(playbackModeLabel('sequential')).toBe('顺序播放')
    expect(playbackModeLabel('repeat-one')).toBe('单曲循环')
    expect(playbackModeLabel('repeat-all')).toBe('列表循环')
    expect(playbackModeLabel('shuffle')).toBe('随机播放')
  })

  it('按播放模式推进曲目下标', () => {
    expect(nextTrackIndex('sequential', -1, 3, 1)).toBe(0)
    expect(nextTrackIndex('sequential', 0, 3, 1)).toBe(1)
    expect(nextTrackIndex('sequential', 2, 3, 1)).toBeNull()
    expect(nextTrackIndex('repeat-one', 2, 3, 1)).toBe(0)
    expect(nextTrackIndex('repeat-all', 2, 3, 1)).toBe(0)
    expect(nextTrackIndex('shuffle', 1, 3, 1, () => 0)).toBe(0)
    expect(nextTrackIndex('shuffle', 1, 3, 1, () => 0.9)).toBe(2)
    expect(nextTrackIndex('shuffle', 0, 1, 1, () => 0.5)).toBe(0)
    expect(nextTrackIndex('shuffle', 2, 3, 1, () => 0)).toBe(0)
    expect(nextTrackIndex('sequential', 0, 3, -1)).toBe(0)
    expect(nextTrackIndex('sequential', 2, 3, -1)).toBe(1)
    expect(nextTrackIndex('sequential', 1, 0, 1)).toBeNull()
  })

  it('非法模式输入回落到顺序播放', () => {
    expect(parsePlaybackMode('shuffle')).toBe('shuffle')
    expect(parsePlaybackMode('dance')).toBe('sequential')
    expect(parsePlaybackMode(undefined)).toBe('sequential')
    expect(parsePlaybackMode(null)).toBe('sequential')
    expect(parsePlaybackMode('repeat-one')).toBe('repeat-one')
  })

  it('状态 payload 缺 mode 时回落到顺序播放', () => {
    const parsed = parseLocalMusicState({ status: 'paused' })
    expect(parsed?.mode).toBe('sequential')
  })
})