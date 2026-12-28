/**
 * 曲库窗口：管理本地/网络歌曲，并控制常驻桌宠窗口里的播放引擎。
 *
 * 播放状态来自 `qiling-music-state` / `-progress`；曲库增删走 Rust 命令。
 * 关闭这个窗口不会停止播放（引擎在桌宠窗口里）。
 */
import { useCallback, useEffect, useState } from 'react'
import { loadQiLingSettings } from '../lib/settings'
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
import {
  formatClock,
  nextPlaybackMode,
  playbackModeLabel,
  type LocalMusicState,
} from './localMusic'
import { useMusicPlayer, type MusicDownload } from './useMusicPlayer'
import {
  addTracksToPlaylist,
  createMusicPlaylist,
  deleteMusicPlaylist,
  loadMusicPlaylists,
  removeTrackFromPlaylist,
  renameMusicPlaylist,
  reorderPlaylistTrack,
  setActiveMusicPlaylist,
  type MusicPlaylistView,
} from './musicPlaylists'

const MOOD_LABELS: Record<string, string> = {
  calm: '舒缓',
  groove: '轻快',
  intense: '激烈',
}

type MusicBusy = '' | 'local' | 'remote' | 'clear' | 'cache' | 'remove' | 'playlist'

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
  return state.trackId ? '已就绪' : '从曲库选一首开始'
}

function newTrackIds(before: MusicLibraryView | null, after: MusicLibraryView): string[] {
  const old = new Set(before?.tracks.map((track) => track.id) ?? [])
  return after.tracks.filter((track) => !old.has(track.id)).map((track) => track.id)
}

export default function MusicApp(): JSX.Element {
  const native = inTauri()
  const player = useMusicPlayer({ enabled: native, progress: true })
  const [library, setLibrary] = useState<MusicLibraryView | null>(null)
  const [playlists, setPlaylists] = useState<MusicPlaylistView | null>(null)
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null)
  const [playlistName, setPlaylistName] = useState('')
  const [renameValue, setRenameValue] = useState('')
  const [pickedIds, setPickedIds] = useState<string[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyTag, setBusyTag] = useState('' as MusicBusy)
  const [seeking, setSeeking] = useState<number | null>(null)
  const [remoteName, setRemoteName] = useState('')
  const [remoteUrl, setRemoteUrl] = useState('')
  const [confirmClear, setConfirmClear] = useState(false)
  const state = player.state
  const status = playerStatusText(state, player.download)
  const musicFollowEnabled = loadQiLingSettings().music
  const tracks = library?.tracks ?? []
  const selectedPlaylist =
    playlists?.playlists.find((item) => item.id === selectedPlaylistId) ?? null
  const playlistTracks = (selectedPlaylist?.trackIds ?? [])
    .map((id) => tracks.find((track) => track.id === id))
    .filter((track): track is MusicTrackView => Boolean(track))
  const controlsDisabled = !native || Boolean(busyTag)

  const refresh = useCallback(async () => {
    if (!native) return
    try {
      setLibrary(await loadMusicLibrary())
      const nextPlaylists = await loadMusicPlaylists()
      setPlaylists(nextPlaylists)
      setSelectedPlaylistId((current) => {
        if (current && nextPlaylists.playlists.some((item) => item.id === current)) return current
        return nextPlaylists.activeId ?? nextPlaylists.playlists[0]?.id ?? null
      })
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
    const onFocus = () => void refresh()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [native, refresh])

  useEffect(() => {
    if (!confirmClear) return
    const timer = window.setTimeout(() => setConfirmClear(false), 4_000)
    return () => window.clearTimeout(timer)
  }, [confirmClear])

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
        setNotice('已添加到曲库，请加入播放列表后再播放')
      } else {
        setNotice('这首已经在曲库中了')
      }
    })
  }

  const removeTrack = (track: MusicTrackView) => {
    if (state.trackId === track.id) player.send({ type: 'stop' })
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
    player.send({ type: 'stop' })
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

  const commitSeek = () => {
    if (seeking === null) return
    player.send({ type: 'seek', position: seeking })
    setSeeking(null)
  }

  const duration = state.durationSec
  const shownPosition = Math.min(
    seeking ?? state.positionSec,
    Math.max(duration, 0.1),
  )

  return (
    <main className="pet-settings music-app" aria-label="器灵曲库">
      <header className="settings-header">
        <h1>器灵 · 曲库</h1>
        <p>
          添加本地文件或网络音频直链；器灵会按当前播放模式播放，并在本机分析节拍与能量。
          关闭这个窗口不会停止播放。
        </p>
      </header>

      {!native && (
        <p className="settings-error" role="alert">
          曲库仅应用内可用：请从器灵设定或托盘菜单打开。
        </p>
      )}

      <section className="settings-section music-now" aria-labelledby="music-now-title">
        <h2 id="music-now-title">正在播放</h2>
        <p className="music-current">
          {state.trackName ? `《${state.trackName}》` : '还没有选择曲目'}
        </p>
        <div className="music-progress">
          <input
            type="range"
            min={0}
            max={Math.max(duration, 0.1)}
            step={0.1}
            value={shownPosition}
            aria-label="播放进度"
            disabled={!native || !state.trackId || duration <= 0 || state.status === 'loading'}
            onChange={(event) => setSeeking(Number(event.target.value))}
            onPointerUp={commitSeek}
            onKeyUp={commitSeek}
            onBlur={commitSeek}
          />
          <span className="music-time">
            {formatClock(shownPosition)} / {formatClock(duration)}
          </span>
        </div>
        <div className="music-controls">
          <button
            type="button"
            disabled={controlsDisabled}
            onClick={() => player.send({ type: 'previous' })}
          >
            上一首
          </button>
          <button
            type="button"
            className="music-play"
            disabled={controlsDisabled}
            onClick={() => player.send({ type: 'toggle' })}
          >
            {state.status === 'playing' ? '暂停' : '播放'}
          </button>
          <button
            type="button"
            disabled={controlsDisabled}
            onClick={() => player.send({ type: 'stop' })}
          >
            停止
          </button>
          <button
            type="button"
            disabled={controlsDisabled}
            onClick={() => player.send({ type: 'next' })}
          >
            下一首
          </button>
          <button
            type="button"
            className="music-mode"
            aria-label={`播放模式：${playbackModeLabel(state.mode)}`}
            disabled={!native}
            onClick={() =>
              player.send({ type: 'setMode', mode: nextPlaybackMode(state.mode) })
            }
          >
            {playbackModeLabel(state.mode)}
          </button>
        </div>
        <label className="music-volume">
          音量
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={state.volume}
            aria-label="音量"
            disabled={!native}
            onChange={(event) => player.send({ type: 'volume', volume: Number(event.target.value) })}
          />
        </label>
        <p role="status" aria-live="polite" className="music-status">
          {status}
        </p>
        {!native && <p className="music-note">当前是浏览器预览，播放引擎只在桌面版运行。</p>}
        {native && !playlists?.activeId && (
          <p className="music-note">播放只从播放列表进行：请先在下方选一个列表，点「播放此列表」。</p>
        )}
        {native && !musicFollowEnabled && (
          <p className="music-note">
            「听音乐时自动切换状态」已关闭：音乐能播放，但灵泡不会跟着节拍切换表情。
          </p>
        )}
      </section>

      <section className="settings-section music-playlists" aria-labelledby="music-playlists-title">
        <h2 id="music-playlists-title">播放列表</h2>
        <p className="music-note">
          可以建多份列表，手动挑选曲库里的歌，调整顺序。播放某份列表后，上一首/下一首按这份列表走。
        </p>
        <div className="music-playlist-create">
          <input
            type="text"
            value={playlistName}
            maxLength={120}
            disabled={!native}
            placeholder="新列表名称"
            onChange={(event) => setPlaylistName(event.target.value)}
          />
          <button
            type="button"
            disabled={controlsDisabled}
            onClick={() =>
              void run('playlist', async () => {
                const view = await createMusicPlaylist(playlistName)
                setPlaylists(view)
                const created = view.playlists[view.playlists.length - 1]
                setSelectedPlaylistId(created?.id ?? null)
                setPlaylistName('')
                setNotice(created ? `已创建《${created.name}》` : '已创建播放列表')
              })
            }
          >
            新建列表
          </button>
        </div>
        {playlists && playlists.playlists.length === 0 && (
          <p className="music-empty">还没有播放列表。新建一份后，可以从曲库勾选歌曲加进去。</p>
        )}
        <ul className="music-playlist-list">
          {(playlists?.playlists ?? []).map((playlist) => (
            <li key={playlist.id}>
              <button
                type="button"
                className={playlist.id === selectedPlaylistId ? 'is-active' : undefined}
                disabled={controlsDisabled}
                onClick={() => {
                  setSelectedPlaylistId(playlist.id)
                  setRenameValue(playlist.name)
                }}
              >
                {playlist.name}
                {playlists?.activeId === playlist.id ? ' · 正在用' : ''}
                {` · ${playlist.trackIds.length} 首`}
              </button>
            </li>
          ))}
        </ul>
        {selectedPlaylist && (
          <>
            <div className="music-playlist-toolbar">
              <input
                type="text"
                value={renameValue || selectedPlaylist.name}
                maxLength={120}
                disabled={!native}
                aria-label="播放列表名称"
                onChange={(event) => setRenameValue(event.target.value)}
              />
              <button
                type="button"
                disabled={controlsDisabled}
                onClick={() =>
                  void run('playlist', async () => {
                    setPlaylists(
                      await renameMusicPlaylist(
                        selectedPlaylist.id,
                        renameValue || selectedPlaylist.name,
                      ),
                    )
                    setNotice('已改名')
                  })
                }
              >
                改名
              </button>
              <button
                type="button"
                disabled={controlsDisabled}
                onClick={() =>
                  void run('playlist', async () => {
                    const view = await setActiveMusicPlaylist(selectedPlaylist.id)
                    setPlaylists(view)
                    const first = playlistTracks.find((track) => track.available) ?? playlistTracks[0]
                    if (first) player.send({ type: 'playTrack', id: first.id })
                    setNotice(`正在播放《${selectedPlaylist.name}》`)
                  })
                }
              >
                播放此列表
              </button>
              <button
                type="button"
                disabled={controlsDisabled || pickedIds.length === 0}
                onClick={() =>
                  void run('playlist', async () => {
                    setPlaylists(await addTracksToPlaylist(selectedPlaylist.id, pickedIds))
                    setPickedIds([])
                    setNotice(`已加入 ${pickedIds.length} 首`)
                  })
                }
              >
                将所选加入列表
              </button>
              <button
                type="button"
                disabled={controlsDisabled || tracks.length === 0}
                onClick={() =>
                  void run('playlist', async () => {
                    setPlaylists(
                      await addTracksToPlaylist(
                        selectedPlaylist.id,
                        tracks.map((track) => track.id),
                      ),
                    )
                    setNotice('已把曲库歌曲加入列表')
                  })
                }
              >
                曲库全部加入
              </button>
              <button
                type="button"
                disabled={controlsDisabled}
                onClick={() =>
                  void run('playlist', async () => {
                    const view = await deleteMusicPlaylist(selectedPlaylist.id)
                    setPlaylists(view)
                    setSelectedPlaylistId(view.playlists[0]?.id ?? null)
                    setNotice('已删除播放列表')
                  })
                }
              >
                删除列表
              </button>
            </div>
            {playlistTracks.length === 0 && (
              <p className="music-empty">这份列表还是空的：在下方曲库勾选歌曲，或点「曲库全部加入」。</p>
            )}
            <ul className="music-track-list">
              {playlistTracks.map((track, index) => (
                <li key={track.id} className={`music-track${state.trackId === track.id ? ' is-active' : ''}`}>
                  <button
                    type="button"
                    className="music-track-main"
                    disabled={controlsDisabled || !track.available}
                    onClick={() =>
                      void run('playlist', async () => {
                        setPlaylists(await setActiveMusicPlaylist(selectedPlaylist.id))
                        player.send({ type: 'playTrack', id: track.id })
                      })
                    }
                  >
                    <span className="music-track-name">{track.name}</span>
                  </button>
                  <button
                    type="button"
                    disabled={controlsDisabled || index === 0}
                    onClick={() =>
                      void run('playlist', async () => {
                        setPlaylists(await reorderPlaylistTrack(selectedPlaylist.id, track.id, index - 1))
                      })
                    }
                  >
                    上移
                  </button>
                  <button
                    type="button"
                    disabled={controlsDisabled || index === playlistTracks.length - 1}
                    onClick={() =>
                      void run('playlist', async () => {
                        setPlaylists(await reorderPlaylistTrack(selectedPlaylist.id, track.id, index + 1))
                      })
                    }
                  >
                    下移
                  </button>
                  <button
                    type="button"
                    disabled={controlsDisabled}
                    onClick={() =>
                      void run('playlist', async () => {
                        setPlaylists(await removeTrackFromPlaylist(selectedPlaylist.id, track.id))
                      })
                    }
                  >
                    移出
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section className="settings-section music-library" aria-labelledby="music-library-title">
        <h2 id="music-library-title">曲库</h2>
        <p className="music-note">
          {library
            ? `共 ${tracks.length} 首 · 网络缓存 ${library.cache.files} 个 / ${formatBytes(
                library.cache.bytes,
              )}`
            : '正在读取曲库…'}
        </p>
        {library && tracks.length === 0 && (
          <p className="music-empty">曲库还是空的：添加本地文件或网络音频直链后，点播放即可。</p>
        )}
        <ul className="music-track-list">
          {tracks.map((track) => {
            const active = state.trackId === track.id
            return (
              <li key={track.id} className={`music-track${active ? ' is-active' : ''}`}>
                <label className="music-pick">
                  <input
                    type="checkbox"
                    checked={pickedIds.includes(track.id)}
                    disabled={controlsDisabled || !selectedPlaylist}
                    onChange={() =>
                      setPickedIds((current) =>
                        current.includes(track.id)
                          ? current.filter((id) => id !== track.id)
                          : [...current, track.id],
                      )
                    }
                  />
                </label>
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
            )
          })}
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
        {!player.connected && native && <p className="music-note">正在连接器灵…</p>}
        {library?.storageDir && (
          <p className="music-note">曲库索引保存在：{library.storageDir}（仅本机）</p>
        )}
        <p className="music-note">
          本地文件只保存路径、不复制；曲库播放使用设定页的三档阈值与表情开关。
          网络歌曲只有你填写的链接会发给对应服务器。
        </p>
      </section>
    </main>
  )
}