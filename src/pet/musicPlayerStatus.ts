import { formatBytes } from './musicLibrary'
import type { LocalMusicState } from './localMusic'
import type { MusicDownload } from './useMusicPlayer'

const MOOD_LABELS: Record<string, string> = {
  calm: '舒缓',
  groove: '轻快',
  intense: '激烈',
}

/** 播放器状态行（导出供测试与复用）。 */
export function playerStatusText(
  state: LocalMusicState,
  download: MusicDownload | null,
): string {
  if (state.status === 'error') return state.error || '播放失败'
  if (download && (state.trackId === null || download.trackId === state.trackId)) {
    return download.total > 0
      ? `正在下载 ${Math.round((download.received / download.total) * 100)}%`
      : `正在下载 ${formatBytes(download.received)}`
  }
  if (state.status === 'loading') return '正在准备音频与节拍…'
  if (state.status === 'playing') {
    const bpm = state.bpm > 0 ? ` · ${Math.round(state.bpm)} BPM` : ''
    const mood = state.mood ? ` · ${MOOD_LABELS[state.mood] ?? ''}` : ''
    return `正在播放${bpm}${mood}`
  }
  if (state.status === 'paused') return '已暂停'
  return state.trackId ? '已就绪' : '从播放列表选一首开始'
}