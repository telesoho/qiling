import { describe, expect, it } from 'vitest'
import {
  MUSIC_VOICE_INTENTS,
  musicTrackDisplayName,
  parseMusicVoiceRequest,
  planMusicVoiceCommand,
  type MusicVoiceSnapshot,
} from './musicVoice'

const tracks = [
  { id: 'track-a', name: '晴天', available: true },
  { id: 'track-b', name: '七里香', available: true },
]

function snapshot(overrides: Partial<MusicVoiceSnapshot> = {}): MusicVoiceSnapshot {
  return {
    status: 'idle',
    mode: 'sequential',
    currentId: null,
    tracks,
    ...overrides,
  }
}

describe('parseMusicVoiceRequest', () => {
  it('accepts every built-in intent with a positive request id', () => {
    for (const intent of MUSIC_VOICE_INTENTS) {
      expect(parseMusicVoiceRequest({ requestId: 7, intent })).toEqual({
        requestId: 7,
        intent,
      })
    }
  })

  it('rejects missing, unknown or malformed payloads', () => {
    expect(parseMusicVoiceRequest(null)).toBeNull()
    expect(parseMusicVoiceRequest({ requestId: 1, intent: 'dance' })).toBeNull()
    expect(parseMusicVoiceRequest({ requestId: 0, intent: 'play' })).toBeNull()
    expect(parseMusicVoiceRequest({ requestId: 1.5, intent: 'play' })).toBeNull()
    expect(parseMusicVoiceRequest({ intent: 'play' })).toBeNull()
  })
})

describe('musicTrackDisplayName', () => {
  it('falls back to the file name when a track has no name', () => {
    expect(musicTrackDisplayName({ name: '', location: '/music/晴天.mp3' })).toBe(
      '晴天.mp3',
    )
    expect(
      musicTrackDisplayName({
        name: '',
        location: 'https://example.com/a/%E4%B8%83%E9%87%8C%E9%A6%99.mp3?token=1',
      }),
    ).toBe('七里香.mp3')
  })
})

describe('planMusicVoiceCommand', () => {
  it('explains an empty library before any playback gate', () => {
    expect(
      planMusicVoiceCommand('play', snapshot({ tracks: [], status: 'playing' })),
    ).toEqual({
      command: null,
      line: '播放列表是空的，先在曲库窗口往列表里加歌',
    })
  })

  it('ignores every command while the player is loading', () => {
    expect(planMusicVoiceCommand('play', snapshot({ status: 'loading' }))).toBeNull()
  })

  it('does not interrupt a track that is already playing', () => {
    expect(
      planMusicVoiceCommand(
        'play',
        snapshot({ status: 'playing', currentId: 'track-a' }),
      ),
    ).toEqual({ command: null, line: '已经在播放了' })
  })

  it('resumes the paused track instead of reloading it', () => {
    expect(
      planMusicVoiceCommand(
        'play',
        snapshot({ status: 'paused', currentId: 'track-a' }),
      ),
    ).toEqual({ command: { type: 'resume' }, line: '好，继续《晴天》' })
  })

  it('falls back to the first available track when the paused track disappeared', () => {
    expect(
      planMusicVoiceCommand(
        'play',
        snapshot({ status: 'paused', currentId: 'missing' }),
      ),
    ).toEqual({ command: { type: 'play' }, line: '好，播放《晴天》' })
  })

  it('replays the remembered track from the start after a manual stop', () => {
    expect(
      planMusicVoiceCommand('play', snapshot({ currentId: 'track-b' })),
    ).toEqual({
      command: { type: 'playTrack', id: 'track-b' },
      line: '好，播放《七里香》',
    })
  })

  it('starts from the first track after a natural end', () => {
    expect(planMusicVoiceCommand('play', snapshot())).toEqual({
      command: { type: 'play' },
      line: '好，播放《晴天》',
    })
  })

  it('treats a failed player like an idle one', () => {
    expect(
      planMusicVoiceCommand(
        'play',
        snapshot({ status: 'error', currentId: 'track-a' }),
      ),
    ).toEqual({
      command: { type: 'playTrack', id: 'track-a' },
      line: '好，播放《晴天》',
    })
  })

  it('ignores an unavailable remembered track and starts from the first available one', () => {
    const unavailable = [
      { id: 'track-a', name: '晴天', available: false },
      { id: 'track-b', name: '七里香', available: true },
    ]

    expect(
      planMusicVoiceCommand(
        'play',
        snapshot({ tracks: unavailable, currentId: 'track-a' }),
      ),
    ).toEqual({ command: { type: 'play' }, line: '好，播放《七里香》' })
  })

  it('stops playback while playing or paused and keeps the session track', () => {
    for (const status of ['playing', 'paused'] as const) {
      expect(
        planMusicVoiceCommand('stop', snapshot({ status, currentId: 'track-a' })),
      ).toEqual({ command: { type: 'stop' }, line: '已停止' })
    }
  })

  it('refuses to stop without a playback session', () => {
    for (const status of ['idle', 'error'] as const) {
      expect(
        planMusicVoiceCommand('stop', snapshot({ status, currentId: 'track-a' })),
      ).toEqual({ command: null, line: '还没在播放，先让我放首歌吧' })
    }
  })

  it('reports an empty library instead of stopping', () => {
    expect(
      planMusicVoiceCommand('stop', snapshot({ status: 'playing', tracks: [] })),
    ).toEqual({ command: null, line: '播放列表是空的，先在曲库窗口往列表里加歌' })
  })

  it('ignores stop while loading', () => {
    expect(planMusicVoiceCommand('stop', snapshot({ status: 'loading' }))).toBeNull()
  })

  it('switches to repeat-one from another mode without touching playback', () => {
    expect(
      planMusicVoiceCommand(
        'repeat-one',
        snapshot({ status: 'playing', mode: 'sequential', currentId: 'track-a' }),
      ),
    ).toEqual({ command: { type: 'setMode', mode: 'repeat-one' }, line: '单曲循环' })
  })

  it('switches to repeat-all while paused and keeps the pause', () => {
    expect(
      planMusicVoiceCommand(
        'repeat-all',
        snapshot({ status: 'paused', mode: 'repeat-one', currentId: 'track-a' }),
      ),
    ).toEqual({ command: { type: 'setMode', mode: 'repeat-all' }, line: '列表循环' })
  })

  it('reports an already active repeat mode without switching again', () => {
    for (const [intent, mode, line] of [
      ['repeat-one', 'repeat-one', '已经是单曲循环了'],
      ['repeat-all', 'repeat-all', '已经是列表循环了'],
      ['shuffle', 'shuffle', '已经是随机播放了'],
    ] as const) {
      expect(
        planMusicVoiceCommand(intent, snapshot({ status: 'playing', mode, currentId: 'track-a' })),
      ).toEqual({ command: null, line })
    }
  })

  it('refuses to change the repeat mode without a playback session', () => {
    for (const status of ['idle', 'error'] as const) {
      for (const intent of ['repeat-one', 'repeat-all', 'shuffle'] as const) {
        expect(
          planMusicVoiceCommand(intent, snapshot({ status, mode: 'sequential', currentId: 'track-a' })),
        ).toEqual({ command: null, line: '还没在播放，先让我放首歌吧' })
      }
    }
  })

  it('reports an empty library instead of changing the repeat mode', () => {
    expect(
      planMusicVoiceCommand('repeat-one', snapshot({ status: 'playing', tracks: [] })),
    ).toEqual({ command: null, line: '播放列表是空的，先在曲库窗口往列表里加歌' })
  })

  it('ignores repeat mode commands while the player is loading', () => {
    for (const intent of ['repeat-one', 'repeat-all', 'shuffle'] as const) {
      expect(planMusicVoiceCommand(intent, snapshot({ status: 'loading' }))).toBeNull()
    }
  })

  it('switches to shuffle without touching playback', () => {
    expect(
      planMusicVoiceCommand(
        'shuffle',
        snapshot({ status: 'playing', mode: 'repeat-all', currentId: 'track-a' }),
      ),
    ).toEqual({ command: { type: 'setMode', mode: 'shuffle' }, line: '随机播放' })
  })

  it('advances to the next track in sequential mode', () => {
    expect(
      planMusicVoiceCommand(
        'next',
        snapshot({ status: 'playing', currentId: 'track-a' }),
      ),
    ).toEqual({
      command: { type: 'playTrack', id: 'track-b' },
      line: '换到《七里香》',
    })
  })

  it('keeps the session on the last sequential track', () => {
    expect(
      planMusicVoiceCommand(
        'next',
        snapshot({ status: 'playing', currentId: 'track-b' }),
      ),
    ).toEqual({ command: null, line: '已经是最后一首了' })
  })

  it('wraps to the first track in both repeat modes', () => {
    for (const mode of ['repeat-one', 'repeat-all'] as const) {
      expect(
        planMusicVoiceCommand(
          'next',
          snapshot({ status: 'playing', mode, currentId: 'track-b' }),
        ),
      ).toEqual({
        command: { type: 'playTrack', id: 'track-a' },
        line: '换到《晴天》',
      })
    }
  })

  it('starts playing the next track while paused', () => {
    expect(
      planMusicVoiceCommand(
        'next',
        snapshot({ status: 'paused', currentId: 'track-a' }),
      ),
    ).toEqual({
      command: { type: 'playTrack', id: 'track-b' },
      line: '换到《七里香》',
    })
  })

  it('refuses to change tracks without a playback session', () => {
    for (const status of ['idle', 'error'] as const) {
      expect(
        planMusicVoiceCommand('next', snapshot({ status, currentId: 'track-a' })),
      ).toEqual({ command: null, line: '还没在播放，先让我放首歌吧' })
    }
  })

  it('starts from the first available track when the current one is unavailable', () => {
    const unavailable = [
      { id: 'track-a', name: '晴天', available: false },
      { id: 'track-b', name: '七里香', available: false },
      { id: 'track-c', name: '夜曲', available: true },
    ]

    expect(
      planMusicVoiceCommand(
        'next',
        snapshot({ status: 'playing', currentId: 'track-b', tracks: unavailable }),
      ),
    ).toEqual({
      command: { type: 'playTrack', id: 'track-c' },
      line: '换到《夜曲》',
    })
  })

  it('ignores next while the player is loading', () => {
    expect(
      planMusicVoiceCommand('next', snapshot({ status: 'loading', currentId: 'track-a' })),
    ).toBeNull()
  })
})
