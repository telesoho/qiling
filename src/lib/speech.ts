import { useEffect, useRef, useState } from 'react'
import { QiLingPhase } from './phase'
import { loadQiLingSettings, type VoiceEnginePreference } from './settings'

export interface VoiceChoice {
  lang: string
  name: string
}

export type LocalSpeakResult = 'played' | 'cancelled' | 'failed' | 'unavailable'
export type QiLingSpeakResult = 'finished' | 'cancelled'

/**
 * Prefer a zh-CN system voice when CosyVoice is not available.
 * Huihui / Yaoyao are only preferred when the OS already installed them.
 */
export function pickChineseVoice<T extends VoiceChoice>(voices: readonly T[]): T | null {
  const langOf = (voice: T) => voice.lang.toLowerCase().replace('_', '-')
  const chinese = voices.filter((voice) => langOf(voice).startsWith('zh'))
  const mainland = chinese.filter((voice) => langOf(voice).startsWith('zh-cn'))
  const pool = mainland.length > 0 ? mainland : chinese
  const female = pool.find((voice) => /huihui|yaoyao|hanhan|female|女/i.test(voice.name))
  return female ?? pool[0] ?? null
}

export function planUtterance(input: {
  voice: boolean
  visible: boolean
  phase: QiLingPhase
  text: string
  handled: string
  /** 队列正在朗读时，底下的思考或旧台词不能把这句掐掉。 */
  hold?: boolean
}): { action: 'speak' | 'stop' | 'keep'; line: string } {
  const line = input.text.trim()
  if (input.hold) return { action: 'keep', line }
  const settled = input.phase === 'ready' || input.phase === 'fallback'
  if (!input.voice || !input.visible || !settled || !line) return { action: 'stop', line: '' }
  if (input.handled === line) return { action: 'keep', line }
  return { action: 'speak', line }
}

/** Automatic speech uses Edge first; local and system engines remain explicit choices. */
export function voiceEngineFor(
  _status: { ready?: boolean } | null | undefined,
  preference: VoiceEnginePreference = 'auto',
): 'edge' | 'cosyvoice' | 'breeze' | 'system' {
  if (preference === 'system') return 'system'
  if (preference === 'cosyvoice') return 'cosyvoice'
  if (preference === 'breeze') return 'breeze'
  return 'edge'
}

export type LocalNeuralEngine = 'cosyvoice' | 'breeze'

export function isLocalNeuralEngine(engine: string): engine is LocalNeuralEngine {
  return engine === 'cosyvoice' || engine === 'breeze'
}

export function voiceEngineLabel(
  engine: 'edge' | 'cosyvoice' | 'breeze' | 'system',
): 'Edge在线语音' | '本地神经音' | '系统音' {
  if (engine === 'edge') return 'Edge在线语音'
  return engine === 'cosyvoice' || engine === 'breeze' ? '本地神经音' : '系统音'
}

/** A cancelled local utterance must not continue on the system voice. */
export function fallbackToSystem(result: LocalSpeakResult): boolean {
  return result === 'failed' || result === 'unavailable'
}

/** Reveal `line` in step with playback. One code point per step, so a Chinese character is one cell. */
export function captionAt(line: string, elapsed: number, duration: number, started: boolean): string {
  const chars = Array.from(line)
  if (!started || chars.length === 0) return ''
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(elapsed)) return chars[0]
  const ratio = Math.min(1, Math.max(0, elapsed / duration))
  const count = Math.min(chars.length, Math.max(1, Math.ceil(ratio * chars.length)))
  return chars.slice(0, count).join('')
}

/** Place the next PCM buffer against the previous one. A late chunk still starts at `now`. */
export function schedulePcmChunk(cursor: number, now: number, duration: number): { start: number; next: number } {
  const start = Math.max(cursor, now)
  return { start, next: start + Math.max(0, duration) }
}

/**
 * System voice only if nothing from local synthesis was heard.
 * Audio already queued should finish; the same sentence must not be spoken twice.
 */
export function streamSpeakResult(input: {
  chunks: number
  error?: 'cancelled' | 'failed' | 'unavailable' | null
}): LocalSpeakResult {
  if (input.chunks > 0) return 'played'
  if (input.error === 'cancelled') return 'cancelled'
  if (input.error === 'unavailable') return 'unavailable'
  return 'failed'
}

export interface VoiceRoute {
  engine: 'edge' | 'cosyvoice' | 'breeze' | 'system'
  detail: string
  preference: VoiceEnginePreference
  edgeVoice: string
}

const SYSTEM_DETAIL = '使用 Windows 系统语音。'
const FALLBACK_DETAIL = '这一句没合成成功，先用了系统语音。下一句会再试所选的声音。'
const EDGE_RETRY_DELAY_MS = 200
const EDGE_MAX_ATTEMPTS = 2

type BoundaryEvent = { charIndex?: number; charLength?: number }

type UtteranceLike = {
  text: string
  lang: string
  voice: SpeechSynthesisVoice | null
  rate: number
  onstart: (() => void) | null
  onboundary: ((event: BoundaryEvent) => void) | null
  onend: (() => void) | null
  onerror: ((event: { error?: string }) => void) | null
}

interface SpeechEngine {
  getVoices(): VoiceChoice[]
  cancel(): void
  speak(utterance: UtteranceLike): void
  resume?: () => void
  addEventListener?: (type: string, listener: () => void) => void
  removeEventListener?: (type: string, listener: () => void) => void
}

interface PcmChunk {
  sampleRate: number
  pcmBase64: string
}

let token = 0
let speaking = false
let pending = false
let needsGap = false
let player: HTMLAudioElement | null = null
let finishPlay: ((result: 'played' | 'cancelled' | 'failed') => void) | null = null
let streamStop: (() => void) | null = null
let routeMemo: VoiceRoute | null = null
let caption = ''
let captionLine = ''
let activeLine = ''
let captionFrame = 0
let captionTimer = 0
let edgeRequestSequence = 0
let activeEdgeRequestId: string | null = null
let audible = false
let audibleLine = ''
let heardLine = ''
let activeSpeakCompletion: ((result: QiLingSpeakResult) => void) | null = null
const listeners = new Set<(value: boolean) => void>()
const captionListeners = new Set<(value: { line: string; text: string }) => void>()
const mouthListeners = new Set<(value: { audible: boolean; audibleLine: string; heardLine: string }) => void>()

// ponytail: fixed rate until a boundary event; per-voice timing if the estimate drifts
const SYSTEM_CHARS_PER_SEC = 5

function setSpeaking(next: boolean): void {
  if (speaking === next) return
  speaking = next
  listeners.forEach((listener) => listener(next))
  if (!next) settleSpeakCompletion('finished')
}

function settleSpeakCompletion(result: QiLingSpeakResult): void {
  const resolve = activeSpeakCompletion
  if (!resolve) return
  activeSpeakCompletion = null
  resolve(result)
}

function setCaption(next: string): void {
  if (captionLine === activeLine && caption === next) return
  captionLine = activeLine
  caption = next
  const snapshot = { line: captionLine, text: caption }
  captionListeners.forEach((listener) => listener(snapshot))
}

function emitMouth(): void {
  const snapshot = { audible, audibleLine, heardLine }
  mouthListeners.forEach((listener) => listener(snapshot))
}

function setAudible(next: boolean): void {
  const line = next ? activeLine : ''
  if (audible === next && audibleLine === line) return
  audible = next
  audibleLine = line
  emitMouth()
}

function setHeard(next: string): void {
  if (heardLine === next) return
  heardLine = next
  emitMouth()
}

/** Heard first, then silence, so a finished line does not flash back to thinking. */
function finishLine(line: string): void {
  if (line) setHeard(line)
  setAudible(false)
}

function clearCaptionClock(): void {
  if (captionFrame) {
    cancelAnimationFrame(captionFrame)
    captionFrame = 0
  }
  if (captionTimer) {
    clearTimeout(captionTimer)
    captionTimer = 0
  }
}

function inTauri(): boolean {
  return typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
}

function newEdgeRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  edgeRequestSequence += 1
  return `${Date.now()}-${edgeRequestSequence}`
}

function engine(): SpeechEngine | null {
  if (typeof window === 'undefined' || !window.speechSynthesis) return null
  return window.speechSynthesis as unknown as SpeechEngine
}

function makeUtterance(line: string, voice: SpeechSynthesisVoice | null): UtteranceLike {
  if (typeof SpeechSynthesisUtterance === 'undefined') {
    return {
      text: line,
      lang: 'zh-CN',
      voice,
      rate: 1,
      onstart: null,
      onboundary: null,
      onend: null,
      onerror: null,
    }
  }
  const utter = new SpeechSynthesisUtterance(line)
  utter.lang = 'zh-CN'
  utter.rate = 1
  if (voice) {
    try {
      utter.voice = voice
    } catch {
      // A voice the engine rejects must not swallow the line. lang still asks for Chinese.
    }
  }
  return utter as unknown as UtteranceLike
}

function classifyLocalError(error: unknown): 'cancelled' | 'unavailable' | 'failed' {
  const text = String(error)
  if (text.includes('cancelled') || text.includes('canceled')) return 'cancelled'
  if (text.includes('unavailable:')) return 'unavailable'
  return 'failed'
}

export type VoiceTestEngine = 'edge' | 'cosyvoice' | 'breeze' | 'system' | 'unavailable'

export const VOICE_TEST_LINE = '你好，现在听到的是播报声音试听。'

export interface VoiceTestPlayback {
  /** `cosyvoice` / `system` say which engine was actually heard. */
  done: Promise<VoiceTestEngine>
  stop: () => void
}

let activeTest: { stop: () => void } | null = null

/**
 * Play one short line with the configured broadcast voice. This is a preview, not
 * a narration: it never touches the pet's line, and it keeps its own player so the
 * setting can be checked while the pet is quiet.
 */
export function startVoiceTest(text: string = VOICE_TEST_LINE): VoiceTestPlayback {
  activeTest?.stop()
  const line = text.trim()
  let resolveDone: (engine: VoiceTestEngine) => void = () => {}
  let finished = false
  const done = new Promise<VoiceTestEngine>((resolve) => {
    resolveDone = resolve
  })
  const settle = (engine: VoiceTestEngine) => {
    if (finished) return
    finished = true
    resolveDone(engine)
  }

  // Create the audio context inside the click handler so the preview is allowed to sound.
  let context: AudioContext | null = null
  if (typeof AudioContext !== 'undefined') {
    try {
      context = new AudioContext()
    } catch {
      context = null
    }
  }
  let cancelled = false
  let edgeRequestId: string | null = null
  let stopAudio = () => {}
  const stop = () => {
    if (cancelled) return
    cancelled = true
    stopAudio()
    if (inTauri()) {
      if (edgeRequestId) {
        void cancelEdgeVoice(edgeRequestId).catch((error: unknown) => {
          console.warn('无法取消 Edge TTS 试听', String(error))
        })
      }
    }
    const current = context
    context = null
    if (current) void current.close().catch(() => {})
    try {
      engine()?.cancel()
    } catch {
      // engines that throw on cancel still must not keep the button busy
    }
    settle('unavailable')
  }
  const playback: VoiceTestPlayback = { done, stop }
  activeTest = playback
  void done.then(() => {
    if (activeTest === playback) activeTest = null
  })

  const finish = (engine: VoiceTestEngine) => {
    if (!cancelled) settle(engine)
  }

  void (async () => {
    try {
      if (!line) {
        settle('unavailable')
        return
      }
      const route: VoiceRoute = inTauri()
        ? await loadVoiceRoute()
        : {
            engine: 'system',
            detail: SYSTEM_DETAIL,
            preference: loadQiLingSettings().voiceEngine,
            edgeVoice: loadQiLingSettings().edgeVoice,
          }
      if (cancelled) return

      if (route.engine === 'edge' && context) {
        const audio = context
        try {
          const { invoke } = await import('@tauri-apps/api/core')
          edgeRequestId = newEdgeRequestId()
          const audioBase64 = await invoke<string>('qiling_edge_voice_synthesize', {
            requestId: edgeRequestId,
            text: line,
            voice: loadQiLingSettings().edgeVoice,
          })
          if (cancelled) return
          const buffer = await audio.decodeAudioData(decodeBase64(audioBase64))
          if (cancelled) return
          const source = audio.createBufferSource()
          source.buffer = buffer
          source.connect(audio.destination)
          const played = await new Promise<boolean>((resolve) => {
            let finished = false
            const finishEdgePreview = (didPlay: boolean) => {
              if (finished) return
              finished = true
              stopAudio = () => {}
              resolve(didPlay)
            }
            source.onended = () => finishEdgePreview(true)
            stopAudio = () => {
              source.onended = null
              try {
                source.stop()
              } catch {
                // already stopped
              }
              finishEdgePreview(false)
            }
            try {
              source.start()
            } catch {
              finishEdgePreview(false)
            }
          })
          if (cancelled) return
          if (played) {
            settle('edge')
            return
          }
        } catch (error) {
          if (cancelled) return
          console.warn('Edge TTS 试听失败，改用系统语音', String(error))
        }
      }

      if (isLocalNeuralEngine(route.engine) && context) {
        const audio = context
        const { Channel, invoke } = await import('@tauri-apps/api/core')
        if (cancelled) return
        let cursor = audio.currentTime
        let lastEnd = cursor
        let played = false
        let abandoned = false
        const sources: AudioBufferSourceNode[] = []
        stopAudio = () => {
          for (const source of sources) {
            try {
              source.stop()
            } catch {
              // already stopped
            }
          }
          sources.length = 0
        }
        const onChunk = new Channel<PcmChunk>()
        onChunk.onmessage = (chunk) => {
          if (cancelled || abandoned) return
          let floats: Float32Array
          try {
            floats = pcm16ToFloat(decodeBase64(chunk.pcmBase64))
          } catch {
            return
          }
          if (floats.length === 0 || !(chunk.sampleRate > 0)) return
          try {
            const buffer = audio.createBuffer(1, floats.length, chunk.sampleRate)
            buffer.getChannelData(0).set(floats)
            const slot = schedulePcmChunk(cursor, audio.currentTime, buffer.duration)
            cursor = slot.next
            lastEnd = cursor
            const source = audio.createBufferSource()
            source.buffer = buffer
            source.connect(audio.destination)
            source.start(slot.start)
            sources.push(source)
            played = true
          } catch {
            // a rejected chunk must not swallow the preview
          }
        }
        let frames = 0
        try {
          frames = await invoke<number>('qiling_voice_synthesize', {
            text: line,
            onChunk,
            engine: route.engine,
          })
        } catch {
          // No local voice: fall back to the system voice below.
        }
        if (cancelled) return
        if (frames > 0 && !played) {
          // Channel messages can trail the command reply; wait for the first one.
          const deadline = Date.now() + 1_000
          while (!played && !cancelled && Date.now() < deadline) {
            await new Promise((resolve) => window.setTimeout(resolve, 10))
          }
        }
        if (cancelled) return
        if (played) {
          const wait = Math.max(0, (lastEnd - audio.currentTime) * 1000) + 150
          await new Promise((resolve) => window.setTimeout(resolve, wait))
          if (cancelled) return
          settle(route.engine)
          return
        }
        abandoned = true
        context = null
        void audio.close().catch(() => {})
      }

      if (cancelled) return
      speakSystemTest(line, finish)
    } catch {
      finish('unavailable')
    }
  })()

  return playback
}

function speakSystemTest(line: string, finish: (engine: VoiceTestEngine) => void): void {
  const synth = engine()
  if (!synth) {
    finish('unavailable')
    return
  }
  let utter: UtteranceLike
  try {
    const voices = synth.getVoices() as Array<VoiceChoice & SpeechSynthesisVoice>
    const chosen = pickChineseVoice(voices)
    utter = makeUtterance(line, (chosen as SpeechSynthesisVoice | undefined) ?? null)
  } catch {
    finish('unavailable')
    return
  }
  const settleOnce = (engine: VoiceTestEngine) => {
    clearTimeout(timer)
    finish(engine)
  }
  // WebView2 occasionally drops the end event; the preview must still come back.
  const timer = window.setTimeout(
    () => settleOnce('system'),
    (Array.from(line).length / SYSTEM_CHARS_PER_SEC + 5) * 1000,
  )
  utter.onend = () => settleOnce('system')
  utter.onerror = () => settleOnce('unavailable')
  try {
    synth.resume?.()
    synth.speak(utter)
  } catch {
    settleOnce('unavailable')
  }
}

export function stopVoiceTest(): void {
  activeTest?.stop()
  activeTest = null
}

export function noteVoiceFallback(error?: unknown): void {
  if (error === undefined) console.warn(FALLBACK_DETAIL)
  else console.warn(FALLBACK_DETAIL, String(error))
  // Do not pin the route. The preview is another window, so a latch kept the pet on the system voice.
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('qiling-voice-fallback'))
  void import('@tauri-apps/api/event')
    .then(({ emit }) => {
      if (typeof window === 'undefined') return
      return emit('qiling-voice-route', { engine: 'system', detail: FALLBACK_DETAIL })
    })
    .catch((error: unknown) => console.warn('无法通知语音回退状态', String(error)))
}

async function cancelLocalVoice(engine?: LocalNeuralEngine): Promise<void> {
  if (!inTauri()) return
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const targets: LocalNeuralEngine[] = engine ? [engine] : ['cosyvoice', 'breeze']
    await Promise.all(targets.map((item) => invoke('qiling_voice_cancel', { engine: item })))
  } catch {
    // The local service is optional. Missing it is the system-voice path.
  }
}

async function cancelEdgeVoice(requestId: string | null): Promise<void> {
  if (!inTauri() || !requestId) return
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('qiling_edge_voice_cancel', { requestId })
}

export async function loadVoiceRoute(): Promise<VoiceRoute> {
  const settings = loadQiLingSettings()
  const { voiceEngine: preference, edgeVoice } = settings
  if (
    routeMemo?.preference === preference &&
    routeMemo.edgeVoice === edgeVoice &&
    (routeMemo.engine !== 'system' || preference === 'system')
  ) {
    return routeMemo
  }
  if (!inTauri()) {
    routeMemo = { engine: 'system', detail: SYSTEM_DETAIL, preference, edgeVoice }
    return routeMemo
  }
  if (preference === 'system') {
    routeMemo = { engine: 'system', detail: SYSTEM_DETAIL, preference, edgeVoice }
    return routeMemo
  }
  if (preference === 'cosyvoice') {
    routeMemo = {
      engine: 'cosyvoice',
      detail: '优先使用本机 CosyVoice。',
      preference,
      edgeVoice,
    }
    return routeMemo
  }
  if (preference === 'breeze') {
    routeMemo = {
      engine: 'breeze',
      detail: '优先使用本机 Breeze-TTS-2。',
      preference,
      edgeVoice,
    }
    return routeMemo
  }
  routeMemo = {
    engine: voiceEngineFor(null, preference),
    detail: preference === 'edge'
      ? '使用 Edge 在线语音；播报文本会发送到在线服务。'
      : '自动优先使用 Edge 在线语音；失败时改用 Windows 系统语音。',
    preference,
    edgeVoice,
  }
  return routeMemo
}

function stopAudio(): void {
  restoreQiLing()
  const stopStream = streamStop
  streamStop = null
  stopStream?.()
  const current = player
  const finish = finishPlay
  player = null
  finishPlay = null
  finish?.('cancelled')
  if (!current) return
  current.onended = null
  current.onerror = null
  current.pause()
  const src = current.src
  current.removeAttribute('src')
  try {
    current.load()
  } catch {
    // ignore
  }
  if (src.startsWith('blob:')) URL.revokeObjectURL(src)
}

function decodeBase64(value: string): ArrayBuffer {
  const binary = atob(value)
  const buffer = new ArrayBuffer(binary.length)
  const bytes = new Uint8Array(buffer)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return buffer
}

/**
 * One AudioContext for the pet's voice. Creating and closing one per sentence
 * restarts the Windows render device and adds a start-up gap before every line,
 * which sounds like the pet stalling on its first word.
 */
let sharedAudio: AudioContext | null = null
/**
 * Everything the pet says runs through this gain, so a detected interruption can
 * pull the voice down before the playback is confirmed and stopped. The system
 * voice has no such control; it can only be stopped.
 */
let voiceGain: GainNode | null = null

/** How far the voice drops while the user is (maybe) interrupting. */
export const BARGE_DUCK_GAIN = 0.35
const DUCK_RAMP_SECONDS = 0.04
/** A hint that is never confirmed fades back instead of leaving the pet quiet. */
const DUCK_HOLD_MS = 1_200
let duckTimer = 0

function audioContextFor(): AudioContext {
  if (!sharedAudio || sharedAudio.state === 'closed') {
    // Device rate, same as the settings preview. PCM chunks still carry their own rate.
    sharedAudio = new AudioContext()
    voiceGain = null
  }
  if (sharedAudio.state === 'suspended') void sharedAudio.resume().catch(() => {})
  return sharedAudio
}

function voiceDestination(context: AudioContext): AudioNode {
  if (context !== sharedAudio) return context.destination
  if (!voiceGain || voiceGain.context !== context) {
    voiceGain = context.createGain()
    voiceGain.connect(context.destination)
  }
  return voiceGain
}

function rampVoiceGain(level: number): void {
  const context = sharedAudio
  if (!context || context.state === 'closed' || !voiceGain) return
  const now = context.currentTime
  voiceGain.gain.cancelScheduledValues(now)
  voiceGain.gain.setTargetAtTime(level, now, DUCK_RAMP_SECONDS)
}

/** Pull the voice down while the runtime decides whether this is a real barge-in. */
export function duckQiLing(): void {
  if (!voiceGain) return
  rampVoiceGain(BARGE_DUCK_GAIN)
  if (typeof window === 'undefined') return
  window.clearTimeout(duckTimer)
  duckTimer = window.setTimeout(() => restoreQiLing(), DUCK_HOLD_MS)
}

/** Full volume again: the hint was a false positive, or the line ended. */
export function restoreQiLing(): void {
  if (typeof window !== 'undefined') {
    window.clearTimeout(duckTimer)
    duckTimer = 0
  }
  rampVoiceGain(1)
}

function pcm16ToFloat(pcm: ArrayBuffer): Float32Array {
  const view = new DataView(pcm)
  const samples = Math.floor(pcm.byteLength / 2)
  const out = new Float32Array(samples)
  for (let i = 0; i < samples; i += 1) out[i] = view.getInt16(i * 2, true) / 32768
  return out
}

function startPcmStream(line: string, mine: number): {
  started: boolean
  push: (chunk: PcmChunk) => void
  finish: () => Promise<'played' | 'cancelled' | 'failed'>
  /** Wait for the first channel chunk. Channel messages can trail the command reply. */
  whenStarted: (timeoutMs: number) => Promise<boolean>
  stop: () => void
} {
  const playback = {
    started: false,
    push(_chunk: PcmChunk) {},
    finish: (): Promise<'played' | 'cancelled' | 'failed'> => Promise.resolve('failed'),
    whenStarted: (_timeoutMs: number) => Promise.resolve(false),
    stop() {},
  }
  if (typeof AudioContext === 'undefined') return playback
  let closed = false
  let streamEnded = false
  let cursor = 0
  let origin = 0
  let scheduled = 0
  const sources: AudioBufferSourceNode[] = []
  let ctx: AudioContext | null = null
  let resolveDone: (result: 'played' | 'cancelled' | 'failed') => void = () => {}
  const done = new Promise<'played' | 'cancelled' | 'failed'>((resolve) => {
    resolveDone = resolve
  })
  let settled = false
  const settle = (result: 'played' | 'cancelled' | 'failed') => {
    if (settled) return
    settled = true
    closed = true
    clearCaptionClock()
    if (streamStop) streamStop = null
    if (mine === token && result === 'played') {
      setCaption(line)
      pending = false
      setSpeaking(false)
      finishLine(line)
    }
    resolveDone(result)
  }
  const paint = () => {
    if (!ctx || !playback.started || settled || mine !== token) return
    const elapsed = Math.max(0, ctx.currentTime - origin)
    const duration = Math.max(scheduled, 0.001)
    setCaption(captionAt(line, elapsed, duration, true))
  }
  const loop = () => {
    captionFrame = 0
    paint()
    if (settled || mine !== token || !ctx) return
    if (streamEnded && ctx.currentTime + 0.02 >= origin + scheduled) {
      settle('played')
      return
    }
    captionFrame = requestAnimationFrame(loop)
  }
  playback.push = (chunk) => {
    if (closed || mine !== token) return
    let floats: Float32Array
    try {
      floats = pcm16ToFloat(decodeBase64(chunk.pcmBase64))
    } catch {
      return
    }
    if (floats.length === 0 || !(chunk.sampleRate > 0)) return
    try {
      if (!ctx) {
        ctx = audioContextFor()
        cursor = ctx.currentTime
        origin = cursor
      }
      const buffer = ctx.createBuffer(1, floats.length, chunk.sampleRate)
      buffer.getChannelData(0).set(floats)
      const slot = schedulePcmChunk(cursor, ctx.currentTime, buffer.duration)
      cursor = slot.next
      scheduled = cursor - origin
      const source = ctx.createBufferSource()
      source.buffer = buffer
      source.connect(voiceDestination(ctx))
      source.start(slot.start)
      sources.push(source)
      if (!playback.started) {
        playback.started = true
        needsGap = false
        setSpeaking(true)
        setAudible(true)
        captionFrame = requestAnimationFrame(loop)
      }
    } catch {
      // A chunk the device rejects must not swallow the rest of the sentence.
    }
  }
  playback.finish = () => {
    streamEnded = true
    if (!playback.started) settle('failed')
    else if (ctx && ctx.currentTime + 0.02 >= origin + scheduled) settle('played')
    else if (!captionFrame) captionFrame = requestAnimationFrame(loop)
    return done
  }
  playback.stop = () => {
    for (const source of sources) {
      try {
        source.stop()
      } catch {
        // already stopped
      }
    }
    sources.length = 0
    // The context is shared, so it stays open for the next line.
    settle('cancelled')
  }
  playback.whenStarted = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs
    while (!playback.started && !settled && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return playback.started
  }
  return playback
}

function playDecodedAudio(
  line: string,
  mine: number,
  context: AudioContext,
  buffer: AudioBuffer,
): Promise<LocalSpeakResult> {
  const source = context.createBufferSource()
  source.buffer = buffer
  source.connect(voiceDestination(context))

  return new Promise((resolve) => {
    let settled = false
    const settle = (result: LocalSpeakResult) => {
      if (settled) return
      settled = true
      clearCaptionClock()
      if (streamStop === stop) streamStop = null
      if (finishPlay === settle) finishPlay = null
      if (mine === token && result === 'played') {
        setCaption(line)
        pending = false
        setSpeaking(false)
        finishLine(line)
      }
      resolve(result)
    }
    const stop = () => {
      source.onended = null
      try {
        source.stop()
      } catch {
        // already stopped
      }
    }
    streamStop = stop
    finishPlay = settle

    const origin = context.currentTime
    const tick = () => {
      captionFrame = 0
      if (settled || mine !== token) return
      setCaption(captionAt(line, context.currentTime - origin, buffer.duration, true))
      captionFrame = requestAnimationFrame(tick)
    }
    source.onended = () => settle('played')
    try {
      source.start()
      needsGap = false
      setSpeaking(true)
      setAudible(true)
      captionFrame = requestAnimationFrame(tick)
    } catch {
      settle('failed')
    }
  })
}

async function tryLocalNeuralVoice(line: string, mine: number): Promise<LocalSpeakResult> {
  const route = await loadVoiceRoute()
  if (mine !== token) return 'cancelled'
  if (!isLocalNeuralEngine(route.engine)) return 'unavailable'
  await cancelLocalVoice(route.engine)
  if (mine !== token) return 'cancelled'
  const playback = startPcmStream(line, mine)
  streamStop = () => playback.stop()
  try {
    const { Channel, invoke } = await import('@tauri-apps/api/core')
    const onChunk = new Channel<PcmChunk>()
    onChunk.onmessage = (chunk) => playback.push(chunk)
    const frames = await invoke<number>('qiling_voice_synthesize', {
      text: line,
      onChunk,
      engine: route.engine,
    })
    if (mine !== token) return 'cancelled'
    if (frames > 0 && !playback.started) {
      // The command reply can overtake the channel messages. Without this wait the
      // system voice would start while the local audio is still on its way, and
      // both would speak the same line.
      await playback.whenStarted(1_000)
    }
    if (mine !== token) return 'cancelled'
    if (!playback.started) {
      // Nothing will sound from the local engine: close it so a straggling chunk
      // can never play under the system voice.
      playback.stop()
      streamStop = null
      return 'failed'
    }
    return await playback.finish()
  } catch (error) {
    if (mine !== token) return 'cancelled'
    const kind = classifyLocalError(error)
    if (playback.started) return playback.finish()
    playback.stop()
    streamStop = null
    if (kind === 'cancelled') return 'cancelled'
    noteVoiceFallback()
    return streamSpeakResult({ chunks: 0, error: kind })
  }
}

async function tryEdgeVoice(line: string, mine: number): Promise<LocalSpeakResult> {
  const route = await loadVoiceRoute()
  if (mine !== token) return 'cancelled'
  if (route.engine !== 'edge') return 'unavailable'

  let lastResult: LocalSpeakResult = 'failed'
  let lastError: unknown
  for (let attempt = 0; attempt < EDGE_MAX_ATTEMPTS; attempt += 1) {
    if (mine !== token) return 'cancelled'
    const requestId = newEdgeRequestId()
    activeEdgeRequestId = requestId
    let synthesisCompleted = false
    let retryable = true
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const audioBase64 = await invoke<string>('qiling_edge_voice_synthesize', {
        requestId,
        text: line,
        voice: loadQiLingSettings().edgeVoice,
      })
      synthesisCompleted = true
      if (mine !== token) return 'cancelled'
      const context = audioContextFor()
      const buffer = await context.decodeAudioData(decodeBase64(audioBase64))
      if (mine !== token) return 'cancelled'
      const result = await playDecodedAudio(line, mine, context, buffer)
      if (result !== 'failed' && result !== 'unavailable') return result
      lastResult = result
      lastError = `Edge audio playback ${result}`
    } catch (error) {
      if (mine !== token) return 'cancelled'
      const kind = classifyLocalError(error)
      if (kind === 'cancelled') return 'cancelled'
      lastResult = kind
      lastError = error
      retryable = synthesisCompleted || kind === 'unavailable'
    } finally {
      if (activeEdgeRequestId === requestId) activeEdgeRequestId = null
    }

    if (retryable && attempt + 1 < EDGE_MAX_ATTEMPTS) {
      await new Promise<void>((resolve) => setTimeout(resolve, EDGE_RETRY_DELAY_MS))
    } else {
      break
    }
  }
  if (mine !== token) return 'cancelled'
  noteVoiceFallback(lastError)
  return lastResult
}

function beginSystemUtterance(line: string, mine: number): void {
  if (mine !== token) return
  const current = engine()
  if (!current) {
    pending = false
    setSpeaking(false)
    setCaption(line)
    finishLine(line)
    return
  }
  needsGap = false
  const voices = current.getVoices() as Array<VoiceChoice & SpeechSynthesisVoice>
  const chosen = pickChineseVoice(voices)
  const utter = makeUtterance(line, (chosen as SpeechSynthesisVoice | undefined) ?? null)
  let sawBoundary = false
  utter.onstart = () => {
    if (mine !== token) return
    setSpeaking(true)
    setAudible(true)
    if (sawBoundary) return
    clearCaptionClock()
    const duration = Math.max(Array.from(line).length, 1) / SYSTEM_CHARS_PER_SEC
    const origin = performance.now()
    const tick = () => {
      if (mine !== token || sawBoundary) return
      setCaption(captionAt(line, (performance.now() - origin) / 1000, duration, true))
      captionTimer = window.setTimeout(tick, 80)
    }
    tick()
  }
  utter.onboundary = (event) => {
    if (mine !== token) return
    sawBoundary = true
    clearCaptionClock()
    const index = event?.charIndex ?? 0
    const length = event?.charLength ?? 0
    const end = Math.min(line.length, Math.max(1, index + length))
    setCaption(line.slice(0, end))
  }
  utter.onend = () => {
    if (mine !== token) return
    clearCaptionClock()
    setCaption(line)
    pending = false
    setSpeaking(false)
    finishLine(line)
  }
  utter.onerror = (event) => {
    if (event?.error === 'interrupted' || event?.error === 'canceled') return
    if (mine !== token) return
    clearCaptionClock()
    setCaption(line)
    pending = false
    setSpeaking(false)
    finishLine(line)
  }
  try {
    current.resume?.()
    current.speak(utter)
    setSpeaking(true)
  } catch {
    clearCaptionClock()
    pending = false
    setSpeaking(false)
    setCaption(line)
    finishLine(line)
  }
}

function speakSystem(line: string, mine: number): void {
  const synth = engine()
  if (!synth || mine !== token) {
    if (mine === token) {
      pending = false
      setSpeaking(false)
      setCaption(line)
      finishLine(line)
    }
    return
  }
  const start = () => beginSystemUtterance(line, mine)
  const kick = () => window.setTimeout(start, needsGap ? 60 : 0)
  if (synth.getVoices().length > 0) {
    kick()
    return
  }
  const onVoices = () => {
    synth.removeEventListener?.('voiceschanged', onVoices)
    kick()
  }
  synth.addEventListener?.('voiceschanged', onVoices)
  try {
    synth.getVoices()
  } catch {
    // ignore
  }
  window.setTimeout(() => {
    synth.removeEventListener?.('voiceschanged', onVoices)
    kick()
  }, 300)
}

async function runSpeak(line: string, mine: number): Promise<void> {
  const route = await loadVoiceRoute()
  if (mine !== token) return
  if (route.engine === 'system') {
    speakSystem(line, mine)
    return
  }
  const local = route.engine === 'edge'
    ? await tryEdgeVoice(line, mine)
    : await tryLocalNeuralVoice(line, mine)
  if (mine !== token) return
  if (!fallbackToSystem(local)) return
  speakSystem(line, mine)
}

/** Read a settled line with the selected engine, falling back to system speech if needed. */
export function speakQiLing(text: string): Promise<QiLingSpeakResult> {
  const line = text.trim()
  if (!line || (!inTauri() && !engine())) {
    if (line) activeLine = line
    stopQiLing()
    return Promise.resolve('cancelled')
  }
  settleSpeakCompletion('cancelled')
  const restarting = pending || speaking || player !== null || streamStop !== null || needsGap
  const mine = ++token
  const done = new Promise<QiLingSpeakResult>((resolve) => {
    activeSpeakCompletion = resolve
  })
  pending = true
  activeLine = line
  restoreQiLing()
  clearCaptionClock()
  setCaption('')
  setHeard('')
  setAudible(false)
  setSpeaking(true)
  if (restarting) {
    needsGap = true
    stopAudio()
    try {
      engine()?.cancel()
    } catch {
      // ignore engines that throw on cancel
    }
    void cancelLocalVoice()
    if (activeEdgeRequestId) {
      void cancelEdgeVoice(activeEdgeRequestId).catch((error: unknown) => {
        console.warn('无法取消 Edge TTS 播报', String(error))
      })
    }
  }
  void runSpeak(line, mine).catch((error: unknown) => {
    if (mine !== token) return
    console.warn('语音播报失败', String(error))
    clearCaptionClock()
    pending = false
    setSpeaking(false)
    setCaption(line)
    finishLine(line)
  })
  return done
}

export function stopQiLing(): void {
  settleSpeakCompletion('cancelled')
  token += 1
  const line = activeLine
  const active = pending || speaking || player !== null || streamStop !== null
  clearCaptionClock()
  pending = false
  setSpeaking(false)
  stopAudio()
  if (line) setCaption(line)
  if (active && line) setHeard(line)
  setAudible(false)
  if (!active) return
  needsGap = true
  try {
    engine()?.cancel()
  } catch {
    // ignore
  }
  void cancelLocalVoice()
  if (activeEdgeRequestId) {
    void cancelEdgeVoice(activeEdgeRequestId).catch((error: unknown) => {
      console.warn('无法取消 Edge TTS 播报', String(error))
    })
  }
}

export function subscribeQiLingSpeaking(onChange: (speaking: boolean) => void): () => void {
  listeners.add(onChange)
  onChange(speaking)
  return () => {
    listeners.delete(onChange)
  }
}

export function isQiLingSpeaking(): boolean {
  return speaking
}

function subscribeQiLingCaption(onChange: (caption: { line: string; text: string }) => void): () => void {
  captionListeners.add(onChange)
  onChange({ line: captionLine, text: caption })
  return () => {
    captionListeners.delete(onChange)
  }
}

function subscribeMouth(
  onChange: (value: { audible: boolean; audibleLine: string; heardLine: string }) => void,
): () => void {
  mouthListeners.add(onChange)
  onChange({ audible, audibleLine, heardLine })
  return () => {
    mouthListeners.delete(onChange)
  }
}

/** Speak a settled line while the pet is visible and voice is on. Repeats are ignored. */
export function usePetSpeech(input: {
  voice: boolean
  visible: boolean
  phase: QiLingPhase
  text: string
  hold?: boolean
}): {
  speaking: boolean
  caption: string
  captionLine: string
  audible: boolean
  audibleLine: string
  heardLine: string
  interrupt: () => void
} {
  const handled = useRef('')
  const textRef = useRef(input.text)
  textRef.current = input.text
  const [speakingNow, setSpeakingNow] = useState(false)
  const [captionNow, setCaptionNow] = useState({ line: '', text: '' })
  const [mouth, setMouth] = useState({ audible: false, audibleLine: '', heardLine: '' })

  useEffect(() => {
    const stopSpeaking = subscribeQiLingSpeaking(setSpeakingNow)
    const stopCaption = subscribeQiLingCaption(setCaptionNow)
    const stopMouth = subscribeMouth(setMouth)
    return () => {
      stopSpeaking()
      stopCaption()
      stopMouth()
    }
  }, [])

  useEffect(() => {
    const plan = planUtterance({
      voice: input.voice,
      visible: input.visible,
      phase: input.phase,
      text: input.text,
      handled: handled.current,
      hold: input.hold,
    })
    if (plan.action === 'speak') {
      handled.current = plan.line
      void speakQiLing(plan.line)
    } else if (plan.action === 'stop') {
      const line = input.text.trim()
      const settled = input.phase === 'ready' || input.phase === 'fallback'
      if (settled && line) handled.current = line
      else if (!line) handled.current = ''
      stopQiLing()
      if (!line) setHeard('')
    }
    return () => {
      // Dev Strict Mode replays effects. Drop the claim so the replay can speak.
      if (plan.action === 'speak') handled.current = ''
    }
  }, [input.voice, input.visible, input.phase, input.text, input.hold])

  useEffect(() => () => stopQiLing(), [])

  const interrupt = () => {
    const line = textRef.current.trim()
    if (line) handled.current = line
    stopQiLing()
  }

  return {
    speaking: speakingNow,
    caption: captionNow.text,
    captionLine: captionNow.line,
    audible: mouth.audible,
    audibleLine: mouth.audibleLine,
    heardLine: mouth.heardLine,
    interrupt,
  }
}
