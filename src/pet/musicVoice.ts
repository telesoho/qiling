/**
 * 音乐语音口令的纯决策层。
 *
 * Rust 只负责识别意图并下发请求；这里把「意图 + 播放器快照」翻译成
 * 「播放器命令 + 台词」。真正的播放、模式和状态都由 LocalMusicPlayer 负责，
 * 所以门控与台词可以脱离音频在单测里验证。
 */
import {
  nextTrackIndex,
  type LocalMusicCommand,
  type LocalMusicStatus,
  type PlaybackMode,
} from './localMusic'
import type { MusicTrackView } from './musicLibrary'

export const MUSIC_VOICE_EVENT = 'qiling-music-voice'

export const MUSIC_VOICE_INTENTS = [
  'play',
  'next',
  'stop',
  'repeat-one',
  'repeat-all',
  'shuffle',
] as const

export type MusicVoiceIntent = (typeof MUSIC_VOICE_INTENTS)[number]

export interface MusicVoiceRequest {
  requestId: number
  intent: MusicVoiceIntent
}

/** 校验 Rust 下发的事件载荷；旧版本或损坏的载荷直接丢弃。 */
export function parseMusicVoiceRequest(value: unknown): MusicVoiceRequest | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const intent = MUSIC_VOICE_INTENTS.find((item) => item === record.intent)
  const requestId = record.requestId
  if (
    !intent ||
    typeof requestId !== 'number' ||
    !Number.isSafeInteger(requestId) ||
    requestId <= 0
  ) {
    return null
  }
  return { requestId, intent }
}

export interface MusicVoiceTrack {
  id: string
  name: string
  /** 本地文件还在或网络歌曲已缓存；不可用的曲目不能作为播放目标。 */
  available: boolean
}

/** 规划口令时需要的只读快照；tracks 是活动播放列表的顺序。 */
export interface MusicVoiceSnapshot {
  status: LocalMusicStatus
  mode: PlaybackMode
  currentId: string | null
  tracks: MusicVoiceTrack[]
}

export interface MusicVoicePlan {
  /** 需要播放器执行的动作；没有动作时只说话或不说话。 */
  command: LocalMusicCommand | null
  line: string
}

const EMPTY_LIBRARY_LINE = '播放列表是空的，先在曲库窗口往列表里加歌'
const ALREADY_PLAYING_LINE = '已经在播放了'
const NO_SESSION_LINE = '还没在播放，先让我放首歌吧'
const LAST_TRACK_LINE = '已经是最后一首了'
const STOPPED_LINE = '已停止'
const REPEAT_ONE_LINE = '单曲循环'
const REPEAT_ALL_LINE = '列表循环'
const SHUFFLE_LINE = '随机播放'
const ALREADY_REPEAT_ONE_LINE = '已经是单曲循环了'
const ALREADY_REPEAT_ALL_LINE = '已经是列表循环了'
const ALREADY_SHUFFLE_LINE = '已经是随机播放了'

/** 曲目显示名：优先曲目名，缺省时用文件名（去掉路径、查询串与 hash）。 */
export function musicTrackDisplayName(track: Pick<MusicTrackView, 'name' | 'location'>): string {
  const name = track.name.trim()
  if (name) return name
  const withoutQuery = track.location.split(/[?#]/)[0] ?? track.location
  const base = withoutQuery.split(/[\\/]/).pop() ?? ''
  if (!base) return '这首歌'
  try {
    return decodeURIComponent(base) || base
  } catch {
    return base
  }
}

function quoted(track: MusicVoiceTrack): string {
  return `《${track.name || '这首歌'}》`
}

/**
 * 把一条音乐口令规划成播放器命令和台词。
 *
 * - 空曲库优先于任何状态门控。
 * - loading 是过渡态：忽略口令，不说也不做。
 * - error 按 idle 处理；paused 只续播，不重新加载曲目。
 * - 返回 null 表示这一轮完全不响应。
 */
export function planMusicVoiceCommand(
  intent: MusicVoiceIntent,
  snapshot: MusicVoiceSnapshot,
): MusicVoicePlan | null {
  const first = snapshot.tracks.find((track) => track.available) ?? snapshot.tracks[0]
  if (!first) {
    return { command: null, line: EMPTY_LIBRARY_LINE }
  }
  if (snapshot.status === 'loading') return null

  const current = snapshot.currentId
    ? (snapshot.tracks.find(
        (track) => track.id === snapshot.currentId && track.available,
      ) ?? null)
    : null

  if (intent === 'next') {
    // 播放会话是“换一首”的前提；error 与 idle 一样没有可推进的会话。
    if (snapshot.status !== 'playing' && snapshot.status !== 'paused') {
      return { command: null, line: NO_SESSION_LINE }
    }
    const index = current
      ? snapshot.tracks.findIndex((track) => track.id === current.id)
      : -1
    const targetIndex = nextTrackIndex(snapshot.mode, index, snapshot.tracks.length, 1)
    if (targetIndex === null) {
      // 顺序播放最后一首：不停止、不切歌，播放会话保持。
      return { command: null, line: LAST_TRACK_LINE }
    }
    // 当前曲目不可用或不在曲库时从第一首可用曲目开始，而不是指向缺失文件。
    const target = current ? snapshot.tracks[targetIndex] : first
    if (!target) return null
    return { command: { type: 'playTrack', id: target.id }, line: `换到${quoted(target)}` }
  }

  if (intent === 'stop') {
    // 播放中或暂停中都能停；停止会保留当前曲目，下次播放从这首开头开始。
    if (snapshot.status !== 'playing' && snapshot.status !== 'paused') {
      return { command: null, line: NO_SESSION_LINE }
    }
    return { command: { type: 'stop' }, line: STOPPED_LINE }
  }

  if (intent === 'repeat-one' || intent === 'repeat-all' || intent === 'shuffle') {
    // 与曲库窗口的模式按钮共用同一份状态；切换模式不改变播放/暂停，也不重播。
    if (snapshot.status !== 'playing' && snapshot.status !== 'paused') {
      return { command: null, line: NO_SESSION_LINE }
    }
    const label =
      intent === 'repeat-one' ? REPEAT_ONE_LINE : intent === 'repeat-all' ? REPEAT_ALL_LINE : SHUFFLE_LINE
    if (snapshot.mode === intent) {
      const line =
        intent === 'repeat-one'
          ? ALREADY_REPEAT_ONE_LINE
          : intent === 'repeat-all'
            ? ALREADY_REPEAT_ALL_LINE
            : ALREADY_SHUFFLE_LINE
      return { command: null, line }
    }
    return { command: { type: 'setMode', mode: intent }, line: label }
  }

  if (intent !== 'play') return null

  if (snapshot.status === 'playing') {
    return { command: null, line: ALREADY_PLAYING_LINE }
  }
  if (snapshot.status === 'paused') {
    if (current) {
      return { command: { type: 'resume' }, line: `好，继续${quoted(current)}` }
    }
    return { command: { type: 'play' }, line: `好，播放${quoted(first)}` }
  }
  if (current) {
    return { command: { type: 'playTrack', id: current.id }, line: `好，播放${quoted(current)}` }
  }
  return { command: { type: 'play' }, line: `好，播放${quoted(first)}` }
}
