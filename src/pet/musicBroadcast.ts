/**
 * 播放状态在桌宠窗口与各管理窗口之间同步。
 *
 * 不用 Tauri 全局事件：多个 WebView 同时 listen 时，播放中的进度会把 IPC 打满并卡死桌面。
 * 同源 BroadcastChannel 只在本机进程内传消息，开销小得多。
 */
export const MUSIC_PLAYER_CHANNEL = 'qiling.music.player.bus'

type MusicBusMessage = { event: string; payload: unknown }

let publisher: BroadcastChannel | null = null

export function publishMusicPlayerEvent(event: string, payload: unknown): void {
  if (typeof BroadcastChannel === 'undefined') return
  try {
    if (!publisher) publisher = new BroadcastChannel(MUSIC_PLAYER_CHANNEL)
    publisher.postMessage({ event, payload } satisfies MusicBusMessage)
  } catch {
    // 隐私模式等环境下 BC 不可用时忽略。
  }
}

export function closeMusicPlayerPublisher(): void {
  publisher?.close()
  publisher = null
}

export function subscribeMusicPlayerEvents(
  onEvent: (event: string, payload: unknown) => void,
): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {}
  let channel: BroadcastChannel | null = null
  try {
    channel = new BroadcastChannel(MUSIC_PLAYER_CHANNEL)
  } catch {
    return () => {}
  }
  const handler = (message: MessageEvent<MusicBusMessage>) => {
    const data = message.data
    if (!data || typeof data.event !== 'string') return
    onEvent(data.event, data.payload)
  }
  channel.addEventListener('message', handler)
  return () => {
    channel?.removeEventListener('message', handler)
    channel?.close()
  }
}