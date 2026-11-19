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

function lastStateOf(emitted: Array<{ event: string; payload?: unknown }>): LocalMusicState | undefined {
  const states = statesOf(emitted)
  return states[states.length - 1]
}

function createPlayer(emitted: Array<{ event: string; payload?: unknown }>): LocalMusicPlayer {
  const library: MusicLibraryView = {
    tracks: [track('track-1'), track('track-2')],
    cache: { files: 0, bytes: 0 },
    storageDir: '/music',
  }
  const deps: LocalMusicPlayerDeps = {
    readTrackAudio: async () => new ArrayBuffer(3),
    loadLibrary: async () => library,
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
    savePlayerState({ version: 1, currentId: 'track-2', volume: 0.8 })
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
    expect(lastStateOf(emitted)?.trackId).toBeNull()

    const nextPlayer = createPlayer(emitted)
    nextPlayer.handleCommand({ type: 'play' })
    await vi.waitFor(() => {
      expect(lastStateOf(emitted)?.status).toBe('playing')
      expect(lastStateOf(emitted)?.trackId).toBe('track-1')
    })
  })

  it('非最后一首自然播完会自动进入下一首并记住新曲目', async () => {
    savePlayerState({ version: 1, currentId: 'track-1', volume: 0.8 })
    const emitted: Array<{ event: string; payload?: unknown }> = []
    const player = createPlayer(emitted)

    player.handleCommand({ type: 'play' })
    await waitForPlaying(emitted, 'track-1')

    FakeAudio.last?.dispatch('ended')
    await waitForPlaying(emitted, 'track-2')

    expect(loadPlayerState().currentId).toBe('track-2')
  })

  it('播放中手动停止会保留当前曲目，重启后从这首 0 秒开始', async () => {
    savePlayerState({ version: 1, currentId: 'track-2', volume: 0.8 })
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
    savePlayerState({ version: 1, currentId: 'track-2', volume: 0.8 })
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
})
