import { beforeEach, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import PlaylistApp from './PlaylistApp'
import { playerStatusText } from './musicPlayerStatus'
import {
  PLAYER_STORAGE_KEY,
  defaultLocalMusicState,
  type LocalMusicState,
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

function state(overrides: Partial<LocalMusicState> = {}): LocalMusicState {
  return { ...defaultLocalMusicState(0.6), ...overrides }
}

describe('播放列表窗口', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { value: memory(), configurable: true })
  })

  it('renders player and playlist controls outside the app', () => {
    const page = renderToStaticMarkup(<PlaylistApp />)
    expect(page).toContain('器灵 · 播放列表')
    expect(page).toContain('播放列表仅应用内可用')
    expect(page).toContain('正在播放')
    expect(page).toContain('新建播放列表')
    expect(page).not.toContain('新建列表')
    expect(page).toContain('定位当前曲目')
    expect(page).toContain('右键列表名或歌曲')
  })

  it('shows the persisted playback mode on first render', () => {
    localStorage.setItem(
      PLAYER_STORAGE_KEY,
      JSON.stringify({ version: 1, currentId: null, volume: 0.8, mode: 'repeat-all' }),
    )
    const page = renderToStaticMarkup(<PlaylistApp />)
    expect(page).toContain('列表循环')
    expect(page).toContain('播放模式：列表循环')
  })

  it('labels the player status for each state', () => {
    expect(playerStatusText(state(), null)).toBe('从播放列表选一首开始')
    expect(playerStatusText(state({ status: 'loading' }), null)).toBe('正在准备音频与节拍…')
    expect(
      playerStatusText(
        state({ status: 'playing', trackId: 'a', bpm: 120, mood: 'groove' }),
        null,
      ),
    ).toBe('正在播放 · 120 BPM · 轻快')
    expect(playerStatusText(state({ status: 'paused', trackId: 'a' }), null)).toBe('已暂停')
  })
})