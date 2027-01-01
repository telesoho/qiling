/**
 * 曲库窗口：管理本地/网络歌曲；播放在 PlaylistApp，列表通过右键加入。
 */
import { useCallback, useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { inTauri } from './sync'
import {
  addLocalMusic,
  addRemoteMusic,
  clearMusicCache,
  clearMusicLibrary,
  formatBytes,
  isHttpUrl,
  loadMusicLibrary,
  musicErrorMessage,
  pickMusicFiles,
  removeMusicTrack,
  trackKindLabel,
  type MusicLibraryView,
  type MusicTrackView,
} from './musicLibrary'
import { loadPlayerState } from './localMusic'
import { sendMusicCommand } from './useMusicPlayer'
import {
  addTracksToPlaylist,
  loadMusicPlaylists,
  setActiveMusicPlaylist,
  type MusicPlaylistView,
} from './musicPlaylists'

type MusicBusy = '' | 'local' | 'remote' | 'clear' | 'cache' | 'remove' | 'playlist'

type ContextMenuState = {
  x: number
  y: number
  trackIds: string[]
} | null

function newTrackIds(before: MusicLibraryView | null, after: MusicLibraryView): string[] {
  const old = new Set(before?.tracks.map((track) => track.id) ?? [])
  return after.tracks.filter((track) => !old.has(track.id)).map((track) => track.id)
}

export default function MusicApp(): JSX.Element {
  const native = inTauri()
  const [library, setLibrary] = useState<MusicLibraryView | null>(null)
  const [playlists, setPlaylists] = useState<MusicPlaylistView | null>(null)
  const [pickedIds, setPickedIds] = useState<string[]>([])
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyTag, setBusyTag] = useState('' as MusicBusy)
  const [remoteName, setRemoteName] = useState('')
  const [remoteUrl, setRemoteUrl] = useState('')
  const [confirmClear, setConfirmClear] = useState(false)
  const tracks = library?.tracks ?? []
  const controlsDisabled = !native || Boolean(busyTag)

  const refresh = useCallback(async () => {
    if (!native) return
    try {
      setLibrary(await loadMusicLibrary())
      setPlaylists(await loadMusicPlaylists())
      setError('')
    } catch (reason) {
      setError(musicErrorMessage(reason))
    }
  }, [native])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (!native) return
    let timer = 0
    const onFocus = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => void refresh(), 150)
    }
    window.addEventListener('focus', onFocus)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [native, refresh])

  useEffect(() => {
    if (!confirmClear) return
    const timer = window.setTimeout(() => setConfirmClear(false), 4_000)
    return () => window.clearTimeout(timer)
  }, [confirmClear])

  useEffect(() => {
    if (!contextMenu) return
    const close = (event: MouseEvent) => {
      const target = event.target
      if (target instanceof Element && target.closest('.music-context-menu')) return
      setContextMenu(null)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setContextMenu(null)
    }
    const timer = window.setTimeout(() => {
      window.addEventListener('click', close)
    }, 0)
    window.addEventListener('keydown', onKey)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('click', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [contextMenu])

  const run = async (tag: MusicBusy, task: () => Promise<void>) => {
    setBusyTag(tag)
    setNotice('')
    setError('')
    try {
      await task()
    } catch (reason) {
      setError(musicErrorMessage(reason))
    } finally {
      setBusyTag('')
    }
  }

  const openTrackMenu = (event: React.MouseEvent, track: MusicTrackView) => {
    event.preventDefault()
    const trackIds = pickedIds.includes(track.id) ? pickedIds : [track.id]
    if (!pickedIds.includes(track.id)) {
      setPickedIds([track.id])
    }
    setContextMenu({ x: event.clientX, y: event.clientY, trackIds })
  }

  const playFromLibrary = (track: MusicTrackView) => {
    if (!track.available) return
    const lists = playlists?.playlists ?? []
    if (lists.length === 0) {
      setNotice('请先新建播放列表，或将歌曲加入列表后再播放。')
      return
    }
    void run('playlist', async () => {
      let view = playlists!
      const containing = lists.find((item) => item.trackIds.includes(track.id))
      let playlistId = containing?.id ?? view.activeId ?? lists[0].id
      if (!containing && !lists.find((item) => item.id === playlistId)?.trackIds.includes(track.id)) {
        view = await addTracksToPlaylist(playlistId, [track.id])
      }
      if (view.activeId !== playlistId) {
        view = await setActiveMusicPlaylist(playlistId)
      }
      setPlaylists(view)
      sendMusicCommand({ type: 'playTrack', id: track.id })
      setNotice(`正在播放《${track.name}》`)
    })
  }

  const addToPlaylist = (playlistId: string, playlistName: string, trackIds: string[]) => {
    setContextMenu(null)
    void run('playlist', async () => {
      setPlaylists(await addTracksToPlaylist(playlistId, trackIds))
      setNotice(`已将 ${trackIds.length} 首加入《${playlistName}》`)
    })
  }

  const addLocal = () =>
    run('local', async () => {
      const paths = await pickMusicFiles()
      if (paths.length === 0) return
      const result = await addLocalMusic(paths)
      setLibrary(result.library)
      if (result.rejected.length > 0) {
        const details = result.rejected
          .slice(0, 3)
          .map((item) => `${item.name}（${musicErrorMessage(item.reason)}）`)
          .join('；')
        setNotice(`${result.rejected.length} 个文件未添加：${details}`)
      } else if (result.addedIds.length === 0) {
        setNotice('这些歌曲已经在曲库里了')
      } else {
        setNotice(`已添加 ${result.addedIds.length} 首到曲库`)
      }
    })

  const addRemote = () => {
    const url = remoteUrl.trim()
    if (!isHttpUrl(url)) {
      setError('请填写 http(s) 开头的音频直链。')
      return
    }
    void run('remote', async () => {
      const before = library
      const view = await addRemoteMusic(remoteName.trim(), url)
      setLibrary(view)
      setRemoteName('')
      setRemoteUrl('')
      if (newTrackIds(before, view).length > 0) {
        setNotice('已添加到曲库，请到播放列表中加入后再播放')
      } else {
        setNotice('这首已经在曲库中了')
      }
    })
  }

  const stopIfPlaying = (trackId: string) => {
    if (loadPlayerState().currentId === trackId) sendMusicCommand({ type: 'stop' })
  }

  const removeTrack = (track: MusicTrackView) => {
    stopIfPlaying(track.id)
    void run('remove', async () => {
      setLibrary(await removeMusicTrack(track.id))
      setPlaylists(await loadMusicPlaylists())
      setPickedIds((current) => current.filter((id) => id !== track.id))
      setNotice(`已移除《${track.name}》`)
    })
  }

  const clearAll = () => {
    if (tracks.length === 0) return
    if (!confirmClear) {
      setConfirmClear(true)
      setNotice('再次点击「确认清空」会删除曲库索引与网络缓存（本地文件不受影响）。')
      return
    }
    setConfirmClear(false)
    sendMusicCommand({ type: 'stop' })
    void run('clear', async () => {
      setLibrary(await clearMusicLibrary())
      setPlaylists(await loadMusicPlaylists())
      setPickedIds([])
      setNotice('曲库已清空')
    })
  }

  const clearCache = () =>
    run('cache', async () => {
      const stats = await clearMusicCache()
      await refresh()
      setNotice(
        stats.files > 0
          ? `已清理 ${stats.files} 个网络缓存（${formatBytes(stats.bytes)}）`
          : '没有可清理的网络缓存',
      )
    })

  return (
    <main className="pet-settings music-app" aria-label="器灵曲库">
      <header className="settings-header">
        <h1>器灵 · 曲库</h1>
        <p>
          添加本地文件或网络音频直链。播放请在播放列表窗口进行；右键歌曲可加入指定播放列表。
        </p>
        {native && (
          <p>
            <button
              type="button"
              className="music-link"
              onClick={() => void invoke('qiling_playlists_open')}
            >
              打开播放列表…
            </button>
          </p>
        )}
      </header>

      {!native && (
        <p className="settings-error" role="alert">
          曲库仅应用内可用：请从器灵设定或托盘菜单打开。
        </p>
      )}

      <section className="settings-section music-library" aria-labelledby="music-library-title">
        <h2 id="music-library-title">曲库</h2>
        <p className="music-note">
          {library
            ? `共 ${tracks.length} 首 · 网络缓存 ${library.cache.files} 个 / ${formatBytes(
                library.cache.bytes,
              )}`
            : '正在读取曲库…'}
          {pickedIds.length > 0 ? ` · 已选 ${pickedIds.length} 首` : ''}
        </p>
        {library && tracks.length === 0 && (
          <p className="music-empty">曲库还是空的：添加本地文件或网络音频直链后，右键加入播放列表。</p>
        )}
        <ul className="music-track-list">
          {tracks.map((track) => (
            <li
              key={track.id}
              className={`music-track${pickedIds.includes(track.id) ? ' is-picked' : ''}`}
              onContextMenu={(event) => openTrackMenu(event, track)}
            >
              <label className="music-pick">
                <input
                  type="checkbox"
                  checked={pickedIds.includes(track.id)}
                  disabled={controlsDisabled}
                  onChange={() =>
                    setPickedIds((current) =>
                      current.includes(track.id)
                        ? current.filter((id) => id !== track.id)
                        : [...current, track.id],
                    )
                  }
                />
              </label>
              <button
                type="button"
                className="music-track-play"
                aria-label={`播放《${track.name}》`}
                title="播放"
                disabled={controlsDisabled || !track.available}
                onClick={() => playFromLibrary(track)}
              >
                ▶
              </button>
              <span
                className="music-track-main"
                title={track.available ? track.name : '文件不可用'}
              >
                <span className="music-track-name">{track.name}</span>
                <span className={`music-badge is-${track.kind}`}>{trackKindLabel(track.kind)}</span>
                {track.kind === 'remote' && (
                  <span className="music-badge">
                    {track.available ? `已缓存 ${formatBytes(track.cacheBytes)}` : '首次播放时下载'}
                  </span>
                )}
                {!track.available && <span className="music-badge is-missing">不可用</span>}
              </span>
              <button
                type="button"
                className="music-track-remove"
                aria-label={`移除《${track.name}》`}
                disabled={controlsDisabled}
                onClick={() => removeTrack(track)}
              >
                移除
              </button>
            </li>
          ))}
        </ul>

        <div className="music-actions">
          <button type="button" disabled={controlsDisabled || busyTag === 'local'} onClick={addLocal}>
            {busyTag === 'local' ? '正在添加…' : '添加本地音乐…'}
          </button>
          <button
            type="button"
            disabled={controlsDisabled || busyTag === 'clear'}
            className={confirmClear ? 'is-danger' : undefined}
            onClick={clearAll}
          >
            {confirmClear ? '确认清空' : '清空曲库'}
          </button>
          <button
            type="button"
            disabled={controlsDisabled || busyTag === 'cache'}
            onClick={clearCache}
          >
            {busyTag === 'cache' ? '正在清理…' : '清理网络缓存'}
          </button>
        </div>

        <details className="music-remote">
          <summary>添加网络歌曲…</summary>
          <p className="music-note">
            支持能直接下载音频的 http(s) 直链（mp3 / wav / flac / ogg / m4a / aac）。
            首次播放会下载到本机缓存，之后不再重复下载。
          </p>
          <label>
            名称（可选）
            <input
              type="text"
              value={remoteName}
              maxLength={120}
              disabled={!native}
              placeholder="不填就用链接里的文件名"
              onChange={(event) => setRemoteName(event.target.value)}
            />
          </label>
          <label>
            音频直链
            <input
              type="url"
              value={remoteUrl}
              maxLength={2048}
              disabled={!native}
              placeholder="https://example.com/song.mp3"
              onChange={(event) => setRemoteUrl(event.target.value)}
            />
          </label>
          <button type="button" disabled={controlsDisabled || busyTag === 'remote'} onClick={addRemote}>
            {busyTag === 'remote' ? '正在添加…' : '添加到曲库'}
          </button>
        </details>

        {notice && (
          <p className="music-notice" role="status" aria-live="polite">
            {notice}
          </p>
        )}
        {error && (
          <p className="settings-error" role="alert">
            {error}
          </p>
        )}
        {library?.storageDir && (
          <p className="music-note">曲库索引保存在：{library.storageDir}（仅本机）</p>
        )}
        <p className="music-note">
          本地文件只保存路径、不复制；曲库播放使用设定页的三档阈值与表情开关。
          网络歌曲只有你填写的链接会发给对应服务器。
        </p>
      </section>

      {contextMenu && (
        <div
          className="music-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          role="menu"
          onClick={(event) => event.stopPropagation()}
        >
          {!playlists || playlists.playlists.length === 0 ? (
            <p className="music-context-empty">还没有播放列表，请先在播放列表窗口新建。</p>
          ) : (
            <>
              <p className="music-context-heading">加入播放列表</p>
              <ul>
                {playlists.playlists.map((playlist) => (
                  <li key={playlist.id}>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() =>
                        addToPlaylist(playlist.id, playlist.name, contextMenu.trackIds)
                      }
                    >
                      {playlist.name}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </main>
  )
}