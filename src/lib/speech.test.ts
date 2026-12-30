import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultPetSettings, saveQiLingSettings } from './settings'
import { BARGE_DUCK_GAIN, captionAt, duckQiLing, fallbackToSystem, isLocalNeuralEngine, loadVoiceRoute, noteVoiceFallback, pickChineseVoice, planUtterance, restoreQiLing, schedulePcmChunk, speakQiLing, startVoiceTest, streamSpeakResult, VOICE_TEST_LINE, voiceEngineFor, voiceEngineLabel } from './speech'

const { emit, invoke } = vi.hoisted(() => ({ emit: vi.fn(), invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/api/event', () => ({ emit }))

describe('器灵语音', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    emit.mockReset()
    invoke.mockReset()
  })

  it('speaks only a settled line, and stops when hidden or muted', () => {
    const line = '这步不错。'
    expect(planUtterance({ voice: true, visible: true, phase: 'analyzing', text: line, handled: '' }).action).toBe('stop')
    expect(planUtterance({ voice: true, visible: true, phase: 'ready', text: line, handled: '' })).toEqual({
      action: 'speak',
      line,
    })
    expect(planUtterance({ voice: true, visible: true, phase: 'ready', text: line, handled: line }).action).toBe('keep')
    expect(planUtterance({ voice: false, visible: true, phase: 'fallback', text: line, handled: '' }).action).toBe('stop')
    expect(planUtterance({ voice: true, visible: true, phase: 'analyzing', text: '', handled: '', hold: true }).action).toBe('keep')
  })

  it('prefers a zh-CN system voice', () => {
    expect(pickChineseVoice([
      { lang: 'en-US', name: 'Microsoft Zira' },
      { lang: 'zh-CN', name: 'Microsoft Huihui' },
    ])?.name).toBe('Microsoft Huihui')
  })

  it('does not keep the system voice after one Edge failure while Edge stays selected', async () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value) },
    })
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {}, dispatchEvent() {} })
    saveQiLingSettings({ ...defaultPetSettings, voiceEngine: 'edge' })
    noteVoiceFallback()
    await expect(loadVoiceRoute()).resolves.toMatchObject({ engine: 'edge', preference: 'edge' })
  })

  it('retries Edge service and decode errors, then falls back with diagnostics', async () => {
    const store = new Map<string, string>()
    const sources: Array<{ onended?: () => void }> = []
    const utterances: Array<{ onend?: () => void }> = []
    const contexts: FakeAudioContext[] = []
    class FakeAudioContext {
      state = 'running'
      currentTime = 0
      destination = {} as AudioNode

      decodeAudioData = vi.fn(async () => ({ duration: 1 } as AudioBuffer))

      constructor() {
        contexts.push(this)
      }

      createGain() {
        return {
          context: this,
          gain: { value: 1, cancelScheduledValues: vi.fn(), setTargetAtTime: vi.fn() },
          connect: vi.fn(),
        } as unknown as GainNode
      }

      createBufferSource() {
        const source = {
          onended: undefined as (() => void) | undefined,
          connect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
          buffer: null,
        }
        sources.push(source)
        return source as unknown as AudioBufferSourceNode
      }
    }
    const speak = vi.fn((utterance: { onend?: () => void }) => utterances.push(utterance))
    const warn = vi.spyOn(console, 'warn')
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value) },
    })
    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {},
      dispatchEvent: vi.fn(),
      setTimeout: vi.fn((callback: () => void, delay: number) => {
        if (delay === 0) callback()
        return 1
      }),
      clearTimeout: vi.fn(),
      speechSynthesis: {
        getVoices: () => [{ lang: 'zh-CN', name: 'Microsoft Huihui' }],
        resume: vi.fn(),
        cancel: vi.fn(),
        speak,
      },
    })
    saveQiLingSettings({ ...defaultPetSettings, voiceEngine: 'edge' })
    invoke
      .mockRejectedValueOnce(new Error('unavailable:temporary Edge service error'))
      .mockResolvedValueOnce('AA==')

    const playback = speakQiLing('需要稳定播出的台词。')
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(sources).toHaveLength(1))
    expect(speak).not.toHaveBeenCalled()
    sources[0].onended?.()
    await expect(playback).resolves.toBe('finished')

    invoke.mockRejectedValue(new Error('unavailable:temporary Edge service error'))
    const fallback = speakQiLing('服务持续不可用时仍保留系统语音回退。')
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(4))
    await vi.waitFor(() => expect(utterances).toHaveLength(1))
    expect(warn).toHaveBeenCalledWith(
      '这一句没合成成功，先用了系统语音。下一句会再试所选的声音。',
      'Error: unavailable:temporary Edge service error',
    )
    warn.mockRestore()
    utterances[0].onend?.()
    await expect(fallback).resolves.toBe('finished')

    contexts[0].decodeAudioData.mockRejectedValueOnce(new Error('temporary audio decode error'))
    invoke.mockResolvedValue('AA==')
    const recoveredDecode = speakQiLing('音频解码偶发失败时也会重试。')
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(6))
    await vi.waitFor(() => expect(sources).toHaveLength(2))
    sources[1].onended?.()
    await expect(recoveredDecode).resolves.toBe('finished')
    contexts[0].state = 'closed'
  })

  it('uses Edge by default and preserves explicit local and system choices', () => {
    expect(voiceEngineFor(null)).toBe('edge')
    expect(voiceEngineFor({ ready: true })).toBe('edge')
    expect(voiceEngineFor(null, 'edge')).toBe('edge')
    expect(voiceEngineFor(null, 'cosyvoice')).toBe('cosyvoice')
    expect(voiceEngineFor(null, 'breeze')).toBe('breeze')
    expect(voiceEngineFor({ ready: true }, 'system')).toBe('system')
    expect(voiceEngineLabel('edge')).toBe('Edge在线语音')
    expect(voiceEngineLabel('cosyvoice')).toBe('本地神经音')
    expect(voiceEngineLabel('breeze')).toBe('本地神经音')
    expect(fallbackToSystem('failed')).toBe(true)
    expect(fallbackToSystem('cancelled')).toBe(false)
    expect(isLocalNeuralEngine('cosyvoice')).toBe(true)
    expect(isLocalNeuralEngine('breeze')).toBe(true)
    expect(isLocalNeuralEngine('edge')).toBe(false)
  })

  it('reveals caption text in step with playback', () => {
    expect(captionAt('你好', 1, 2, true)).toBe('你')
    expect(captionAt('abcd', 0, 4, false)).toBe('')
  })

  it('abuts streamed chunks and does not repeat a line that already started', () => {
    const first = schedulePcmChunk(0, 1, 0.4)
    const second = schedulePcmChunk(first.next, 1.1, 0.25)
    expect(second.start).toBe(first.start + 0.4)
    expect(fallbackToSystem(streamSpeakResult({ chunks: 1, error: 'failed' }))).toBe(false)
    expect(fallbackToSystem(streamSpeakResult({ chunks: 0, error: 'failed' }))).toBe(true)
  })

  it('plays a preview line and settles when no voice engine is available', async () => {
    const playback = startVoiceTest(VOICE_TEST_LINE)
    await expect(playback.done).resolves.toBe('unavailable')
    expect(VOICE_TEST_LINE).toContain('试听')
  })

  it('stops a running preview without waiting for playback to end', async () => {
    const playback = startVoiceTest(VOICE_TEST_LINE)
    playback.stop()
    await expect(playback.done).resolves.toBe('unavailable')
  })

  it('ducks the voice before interruption and is harmless without a player', () => {
    expect(BARGE_DUCK_GAIN).toBeGreaterThan(0)
    expect(BARGE_DUCK_GAIN).toBeLessThan(1)
    // Nothing has been played yet, so there is no gain to move.
    expect(() => duckQiLing()).not.toThrow()
    expect(() => restoreQiLing()).not.toThrow()
  })
})
