import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_MUSIC_TUNING } from './music'
import {
  MUSIC_STATE_EVENT,
  loadPlayerState,
  savePlayerState,
  type LocalMusicState,
} from './localMusic'
import { LocalMusicPlayer, type LocalMusicPlayerDeps } from './localMusicPlayer'
import type { MusicLibraryView, MusicTrackView } from './musicLibrary'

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

function track(id: string): MusicTrackView {
  return {
    id,
    kind: 'local',
    name: id,
    location: `/${id}.mp3`,
    addedAt: 0,
    mime: 'audio/mpeg',
    available: true,
    cached: false,
    cacheBytes: 0,
  }
}

class FakeAudio {
  static last: FakeAudio | null = null

  currentTime = 0
  duration = 180
  readyState = 1
  src = ''
  volume = 1
  preload = ''
  private readonly listeners = new Map<string, Set<() => void>>()

  constructor() {
    FakeAudio.last = this
  }

  addEventListener(type: string, listener: () => void): void {
    const listeners = this.listeners.get(type) ?? new Set<() => void>()
    listeners.add(listener)
    this.listeners.set(type, listeners)
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  dispatch(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener()
  }

  play(): Promise<void> {
    return Promise.resolve()
  }

  pause(): void {}

  load(): void {}

  removeAttribute(name: string): void {
    if (name === 'src') this.src = ''
  }
}

class FakeAudioContext {
  state: AudioContextState = 'running'
  sampleRate = 48_000

  createAnalyser(): AnalyserNode {
    return {
      fftSize: 2048,
      frequencyBinCount: 1024,
      smoothingTimeConstant: 0.68,
      minDecibels: -90,
      maxDecibels: -18,
      connect: () => {},
      getByteFrequencyData: () => {},
      getFloatTimeDomainData: () => {},
    } as unknown as AnalyserNode
  }

  createGain(): GainNode {
    return { gain: { value: 1 }, connect: () => {} } as unknown as GainNode
  }

  createMediaElementSource(): MediaElementAudioSourceNode {
    return { connect: () => {} } as unknown as MediaElementAudioSourceNode
  }

  resume(): Promise<void> {
    return Promise.resolve()
  }

  close(): Promise<void> {
    this.state = 'closed'
    return Promise.resolve()
  }

  decodeAudioData(): Promise<AudioBuffer> {
    return Promise.reject(new Error('decode disabled in this test'))
  }
}

const fakeWindow = {
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout: () => 1,
  clearTimeout: () => {},
  AudioContext: FakeAudioContext,
}

function statesOf(emitted: Array<{ event: string; payload?: unknown }>): LocalMusicState[] {
  return emitted
    .filter((entry) => entry.event === MUSIC_STATE_EVENT)
    .map((entry) => entry.payload as LocalMusicState)
}

/** loadTrack 会先发一条 loading；用它来断言切模式没有触发重新加载。 */
function loadingCount(emitted: Array<{ event: string; payload?: unknown }>): number {
  return statesOf(emitted).filter((state) => state.status === 'loading').length
}

function lastStateOf(emitted: Array<{ event: string; payload?: unknown }>): LocalMusicState | undefined {
  const states = statesOf(emitted)
  return states[states.length - 1]
}

function createPlayer(
  emitted: Array<{ event: string; payload?: unknown }>,
  tracks: MusicTrackView[] = [track('track-1'), track('track-2')],
): LocalMusicPlayer {
  const library: MusicLibraryView = {
    tracks,
    cache: { files: 0, bytes: 0 },
    storageDir: '/music',
  }
  const deps: LocalMusicPlayerDeps = {
    readTrackAudio: async () => new ArrayBuffer(3),
    loadQueue: async () => library,
    emit: (event, payload) => {
      emitted.push({ event, payload })
    },
    onSense: () => {},
    getTuning: () => DEFAULT_MUSIC_TUNING,
    now: () => 0,
  }
  return new LocalMusicPlayer(deps)
}

async function waitForPlaying(
  emitted: Array<{ event: string; payload?: unknown }>,
  trackId: string,
): Promise<void> {
  await vi.waitFor(() => {
    const state = lastStateOf(emitted)
    expect(state?.status).toBe('playing')
    expect(state?.trackId).toBe(trackId)
  })
}

describe('本地音乐播放器：自然播完与手动停止', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { value: memory(), configurable: true })
    FakeAudio.last = null
    vi.stubGlobal('window', fakeWindow)
    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('Audio', FakeAudio)
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('自然播完最后一首会清空当前曲目，下一次从第一首开始', async () => {
    savePlayerState({ version: 1, currentId: 'track-2', volume: 0.8, mode: 'sequential' })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'play' })
    await vi.waitFor(() => {
      expect(lastStateOf(emitted)?.status).toBe('playing')
    })
    expect(lastStateOf(emitted)?.trackId).toBe('track-2')

    FakeAudio.last?.dispatch('ended')
    await vi.waitFor(() => {
      expect(lastStateOf(emitted)?.status).toBe('idle')
    })

    expect(loadPlayerState().currentId).toBeNull()
    expect(loadPlayerState().mode).toBe('sequential')
    expect(player.snapshot().currentId).toBeNull()
    expect(lastStateOf(emitted)?.trackId).toBeNull()

    const nextPlayer = createPlayer(emitted)
    nextPlayer.handleCommand({ type: 'play' })
    await vi.waitFor(() => {
      expect(lastStateOf(emitted)?.status).toBe('playing')
      expect(lastStateOf(emitted)?.trackId).toBe('track-1')
    })
  })

  it('非最后一首自然播完会自动进入下一首并记住新曲目', async () => {
    savePlayerState({ version: 1, currentId: 'track-1', volume: 0.8, mode: 'sequential' })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'play' })
    await waitForPlaying(emitted, 'track-1')

    FakeAudio.last?.dispatch('ended')
    await waitForPlaying(emitted, 'track-2')

    expect(loadPlayerState().currentId).toBe('track-2')
  })

  it('播放中手动停止会保留当前曲目，重启后从这首 0 秒开始', async () => {
    savePlayerState({ version: 1, currentId: 'track-2', volume: 0.8, mode: 'sequential' })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'play' })
    await waitForPlaying(emitted, 'track-2')

    player.handleCommand({ type: 'stop' })
    await vi.waitFor(() => {
      expect(lastStateOf(emitted)?.status).toBe('idle')
    })

    expect(loadPlayerState().currentId).toBe('track-2')
    expect(lastStateOf(emitted)?.trackId).toBe('track-2')

    const nextPlayer = createPlayer(emitted)
    nextPlayer.handleCommand({ type: 'play' })
    await waitForPlaying(emitted, 'track-2')
    expect(FakeAudio.last?.currentTime).toBe(0)
  })

  it('暂停中手动停止同样保留当前曲目', async () => {
    savePlayerState({ version: 1, currentId: 'track-2', volume: 0.8, mode: 'sequential' })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'play' })
    await waitForPlaying(emitted, 'track-2')

    player.handleCommand({ type: 'pause' })
    await vi.waitFor(() => {
      expect(lastStateOf(emitted)?.status).toBe('paused')
    })

    player.handleCommand({ type: 'stop' })
    await vi.waitFor(() => {
      expect(lastStateOf(emitted)?.status).toBe('idle')
    })

    expect(loadPlayerState().currentId).toBe('track-2')
    expect(lastStateOf(emitted)?.trackId).toBe('track-2')
  })

  it('重启后在空闲快照里仍记得上次手动停止的曲目', () => {
    savePlayerState({ version: 1, currentId: 'track-2', volume: 0.8, mode: 'sequential' })
    const player = createPlayer([])

    expect(player.snapshot()).toEqual({
      status: 'idle',
      currentId: 'track-2',
      mode: 'sequential',
    })
  })

  it('暂停后执行续播会从原进度继续同一首，而不是重新加载', async () => {
    savePlayerState({ version: 1, currentId: 'track-2', volume: 0.8, mode: 'sequential' })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'play' })
    await waitForPlaying(emitted, 'track-2')
    const audio = FakeAudio.last
    if (!audio) throw new Error('audio element missing')
    audio.currentTime = 42

    player.handleCommand({ type: 'pause' })
    await vi.waitFor(() => {
      expect(lastStateOf(emitted)?.status).toBe('paused')
    })
    const loads = loadingCount(emitted)

    const status = await player.execute({ type: 'resume' })

    expect(status).toBe('playing')
    expect(lastStateOf(emitted)?.trackId).toBe('track-2')
    expect(lastStateOf(emitted)?.positionSec).toBeGreaterThan(0)
    expect(loadingCount(emitted)).toBe(loads)
  })

  it('重启后按持久化的模式初始化', () => {
    savePlayerState({ version: 1, currentId: 'track-1', volume: 0.5, mode: 'repeat-one' })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'requestState' })
    expect(lastStateOf(emitted)?.mode).toBe('repeat-one')
    expect(lastStateOf(emitted)?.volume).toBeCloseTo(0.5)
  })

  it('空闲时也能切模式并持久化', () => {
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'setMode', mode: 'repeat-one' })
    const state = lastStateOf(emitted)
    expect(state?.status).toBe('idle')
    expect(state?.trackId).toBeNull()
    expect(state?.positionSec).toBe(0)
    expect(state?.mode).toBe('repeat-one')
    expect(loadPlayerState().mode).toBe('repeat-one')
  })

  it('播放中切模式只改模式，不重播、不跳进度', async () => {
    savePlayerState({ version: 1, currentId: 'track-1', volume: 0.8, mode: 'sequential' })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'play' })
    await waitForPlaying(emitted, 'track-1')
    const audio = FakeAudio.last
    if (!audio) throw new Error('audio element missing')
    audio.currentTime = 42
    const loads = loadingCount(emitted)

    player.handleCommand({ type: 'setMode', mode: 'repeat-one' })
    await vi.waitFor(() => {
      expect(lastStateOf(emitted)?.mode).toBe('repeat-one')
    })

    expect(lastStateOf(emitted)?.status).toBe('playing')
    expect(lastStateOf(emitted)?.trackId).toBe('track-1')
    expect(lastStateOf(emitted)?.positionSec).toBeCloseTo(42)
    expect(loadingCount(emitted)).toBe(loads)
    expect(audio.currentTime).toBeCloseTo(42)
    expect(loadPlayerState().mode).toBe('repeat-one')
    expect(loadPlayerState().currentId).toBe('track-1')
  })

  it('暂停中切模式保持暂停与进度', async () => {
    savePlayerState({ version: 1, currentId: 'track-1', volume: 0.8, mode: 'sequential' })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'play' })
    await waitForPlaying(emitted, 'track-1')
    const audio = FakeAudio.last
    if (!audio) throw new Error('audio element missing')
    audio.currentTime = 30

    player.handleCommand({ type: 'pause' })
    await vi.waitFor(() => {
      expect(lastStateOf(emitted)?.status).toBe('paused')
    })
    const loads = loadingCount(emitted)

    player.handleCommand({ type: 'setMode', mode: 'repeat-all' })
    await vi.waitFor(() => {
      expect(lastStateOf(emitted)?.mode).toBe('repeat-all')
    })

    expect(lastStateOf(emitted)?.status).toBe('paused')
    expect(lastStateOf(emitted)?.positionSec).toBeCloseTo(30)
    expect(loadingCount(emitted)).toBe(loads)
    expect(audio.currentTime).toBeCloseTo(30)
    expect(loadPlayerState().mode).toBe('repeat-all')
  })

  it('单曲循环自然播完重播当前曲目', async () => {
    savePlayerState({ version: 1, currentId: 'track-1', volume: 0.8, mode: 'repeat-one' })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'play' })
    await waitForPlaying(emitted, 'track-1')
    const audio = FakeAudio.last
    if (!audio) throw new Error('audio element missing')
    audio.currentTime = 170

    audio.dispatch('ended')
    await vi.waitFor(() => {
      expect(lastStateOf(emitted)?.status).toBe('playing')
      expect(lastStateOf(emitted)?.trackId).toBe('track-1')
      expect(FakeAudio.last?.currentTime).toBe(0)
    })
    expect(loadPlayerState().currentId).toBe('track-1')
    expect(loadPlayerState().mode).toBe('repeat-one')
  })

  it('列表循环自然播完最后一首回到第一首', async () => {
    savePlayerState({ version: 1, currentId: 'track-2', volume: 0.8, mode: 'repeat-all' })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'play' })
    await waitForPlaying(emitted, 'track-2')

    FakeAudio.last?.dispatch('ended')
    await waitForPlaying(emitted, 'track-1')
    expect(loadPlayerState().currentId).toBe('track-1')
    expect(loadPlayerState().mode).toBe('repeat-all')
  })

  it('顺序播放最后一首手动下一首不停止当前曲目', async () => {
    savePlayerState({ version: 1, currentId: 'track-2', volume: 0.8, mode: 'sequential' })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'play' })
    await waitForPlaying(emitted, 'track-2')
    const audio = FakeAudio.last
    if (!audio) throw new Error('audio element missing')
    audio.currentTime = 42
    const loads = loadingCount(emitted)

    player.handleCommand({ type: 'next' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(lastStateOf(emitted)?.status).toBe('playing')
    expect(lastStateOf(emitted)?.trackId).toBe('track-2')
    expect(loadingCount(emitted)).toBe(loads)
    expect(audio.currentTime).toBeCloseTo(42)

    // 无操作不能推进 generation，否则这次 ended 会被忽略、顺序播放永远不会停。
    audio.dispatch('ended')
    await vi.waitFor(() => {
      expect(lastStateOf(emitted)?.status).toBe('idle')
    })
    expect(loadPlayerState().currentId).toBeNull()
  })

  it('单曲/列表循环最后一首手动下一首回到第一首', async () => {
    for (const mode of ['repeat-one', 'repeat-all'] as const) {
      const emitted: Array<{ event: string; payload?: unknown }> = []
      savePlayerState({ version: 1, currentId: 'track-2', volume: 0.8, mode })
      const player = createPlayer(emitted)

      player.handleCommand({ type: 'play' })
      await waitForPlaying(emitted, 'track-2')

      player.handleCommand({ type: 'next' })
      await waitForPlaying(emitted, 'track-1')
      expect(loadPlayerState().currentId).toBe('track-1')
      expect(loadPlayerState().mode).toBe(mode)
    }
  })

  it('随机播放自然播完会换到另一首', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    savePlayerState({ version: 1, currentId: 'track-2', volume: 0.8, mode: 'shuffle' })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'play' })
    await waitForPlaying(emitted, 'track-2')

    FakeAudio.last?.dispatch('ended')
    await waitForPlaying(emitted, 'track-1')
    expect(loadPlayerState().currentId).toBe('track-1')
    expect(loadPlayerState().mode).toBe('shuffle')
    random.mockRestore()
  })

  it('随机播放手动下一首不按列表顺序回绕', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    savePlayerState({ version: 1, currentId: 'track-1', volume: 0.8, mode: 'shuffle' })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'play' })
    await waitForPlaying(emitted, 'track-1')

    player.handleCommand({ type: 'next' })
    await waitForPlaying(emitted, 'track-2')
    expect(loadPlayerState().mode).toBe('shuffle')
    random.mockRestore()
  })

  it('列表循环下第一首的上一首仍回到第一首', async () => {
    savePlayerState({ version: 1, currentId: 'track-1', volume: 0.8, mode: 'repeat-all' })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'play' })
    await waitForPlaying(emitted, 'track-1')
    const loads = loadingCount(emitted)

    player.handleCommand({ type: 'previous' })
    await vi.waitFor(() => {
      expect(loadingCount(emitted)).toBeGreaterThan(loads)
    })
    await waitForPlaying(emitted, 'track-1')
    expect(lastStateOf(emitted)?.trackId).toBe('track-1')
  })
})
