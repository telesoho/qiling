/**
 * 播放列表窗口：管理播放列表、播放器控制；曲库入库在 MusicApp。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { loadQiLingSettings } from '../lib/settings'
import { inTauri } from './sync'
import {
  loadMusicLibrary,
  musicErrorMessage,
  trackKindLabel,
  type MusicLibraryView,
  type MusicTrackView,
} from './musicLibrary'
import {
  formatClock,
  nextPlaybackMode,
  playbackModeLabel,
} from './localMusic'
import { useMusicPlayer } from './useMusicPlayer'
import { playerStatusText } from './musicPlayerStatus'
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

type PlaylistBusy = '' | 'playlist'

type PlaylistContextMenu =
  | { kind: 'playlist'; x: number; y: number; playlistId: string }
  | { kind: 'tracks'; x: number; y: number; playlistId: string; trackIds: string[] }
  | null

export default function PlaylistApp(): JSX.Element {
  const native = inTauri()
  const player = useMusicPlayer({ enabled: native, progress: true })
  const [library, setLibrary] = useState<MusicLibraryView | null>(null)
  const [playlists, setPlaylists] = useState<MusicPlaylistView | null>(null)
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null)
  const [playlistName, setPlaylistName] = useState('')
  const [creatingPlaylist, setCreatingPlaylist] = useState(false)
  const [renameTarget, setRenameTarget] = useState<{ id: string; value: string } | null>(null)
  const [pickedIds, setPickedIds] = useState<string[]>([])
  const [contextMenu, setContextMenu] = useState<PlaylistContextMenu>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyTag, setBusyTag] = useState('' as PlaylistBusy)
  const [seeking, setSeeking] = useState<number | null>(null)
  const trackRowRefs = useRef<Map<string, HTMLLIElement>>(new Map())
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
  const copyTargets = (playlists?.playlists ?? []).filter(
    (item) => item.id !== selectedPlaylistId,
  )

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

  const run = async (tag: PlaylistBusy, task: () => Promise<void>) => {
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

  const commitSeek = () => {
    if (seeking === null) return
    player.send({ type: 'seek', position: seeking })
    setSeeking(null)
  }

  const scrollToTrack = (trackId: string) => {
    const el = trackRowRefs.current.get(trackId)
    if (el) {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      return true
    }
    return false
  }

  const locateCurrentTrack = () => {
    const activeId = playlists?.activeId
    const trackId = state.trackId
    if (!activeId) {
      setNotice('还没有活动播放列表，请先在列表中播放一首歌曲。')
      return
    }
    if (!trackId) {
      setNotice('当前没有在播或已选的曲目。')
      return
    }
    const activeList = playlists?.playlists.find((item) => item.id === activeId)
    if (!activeList?.trackIds.includes(trackId)) {
      setNotice('当前曲目不在活动播放列表中。')
      return
    }
    const doScroll = () => {
      requestAnimationFrame(() => {
        if (!scrollToTrack(trackId)) {
          requestAnimationFrame(() => {
            if (!scrollToTrack(trackId)) setNotice('未能滚动到当前曲目，请稍后再试。')
          })
        }
      })
    }
    if (selectedPlaylistId !== activeId) {
      setSelectedPlaylistId(activeId)
      requestAnimationFrame(() => requestAnimationFrame(doScroll))
    } else {
      doScroll()
    }
  }

  const startRenamePlaylist = (playlistId: string) => {
    const playlist = playlists?.playlists.find((item) => item.id === playlistId)
    if (!playlist) return
    setContextMenu(null)
    setRenameTarget({ id: playlistId, value: playlist.name })
  }

  const confirmRenamePlaylist = () => {
    if (!renameTarget) return
    const name = renameTarget.value.trim()
    if (!name) return
    const id = renameTarget.id
    setRenameTarget(null)
    void run('playlist', async () => {
      setPlaylists(await renameMusicPlaylist(id, name))
      setNotice('已改名')
    })
  }

  const submitCreatePlaylist = () => {
    void run('playlist', async () => {
      const view = await createMusicPlaylist(playlistName)
      setPlaylists(view)
      const created = view.playlists[view.playlists.length - 1]
      setSelectedPlaylistId(created?.id ?? null)
      setPlaylistName('')
      setCreatingPlaylist(false)
      setNotice(created ? `已创建《${created.name}》` : '已创建播放列表')
    })
  }

  const deletePlaylist = (playlistId: string) => {
    setContextMenu(null)
    void run('playlist', async () => {
      const view = await deleteMusicPlaylist(playlistId)
      setPlaylists(view)
      setSelectedPlaylistId(view.playlists[0]?.id ?? null)
      setPickedIds([])
      setNotice('已删除播放列表')
    })
  }

  const openPlaylistMenu = (event: React.MouseEvent, playlistId: string) => {
    event.preventDefault()
    setContextMenu({ kind: 'playlist', x: event.clientX, y: event.clientY, playlistId })
  }

  const openTracksMenu = (event: React.MouseEvent, track: MusicTrackView) => {
    event.preventDefault()
    if (!selectedPlaylist) return
    const trackIds = pickedIds.includes(track.id) ? pickedIds : [track.id]
    if (!pickedIds.includes(track.id)) setPickedIds([track.id])
    setContextMenu({
      kind: 'tracks',
      x: event.clientX,
      y: event.clientY,
      playlistId: selectedPlaylist.id,
      trackIds,
    })
  }

  const copyTracksTo = (targetId: string, trackIds: string[]) => {
    setContextMenu(null)
    void run('playlist', async () => {
      if (trackIds.length === 0) return
      const view = await addTracksToPlaylist(targetId, trackIds)
      setPlaylists(view)
      const target = view.playlists.find((p) => p.id === targetId)
      setNotice(target ? `已拷贝到《${target.name}》` : '已拷贝到其他播放列表')
    })
  }

  const removeTracksFromList = (playlistId: string, trackIds: string[]) => {
    setContextMenu(null)
    void run('playlist', async () => {
      if (trackIds.length === 0) return
      const count = trackIds.length
      let view = playlists!
      for (const trackId of trackIds) {
        view = await removeTrackFromPlaylist(playlistId, trackId)
      }
      setPlaylists(view)
      setPickedIds([])
      setNotice(`已从列表移出 ${count} 首`)
    })
  }

  const duration = state.durationSec
  const shownPosition = Math.min(seeking ?? state.positionSec, Math.max(duration, 0.1))

  return (
    <main className="pet-settings music-app playlist-app" aria-label="器灵播放列表">
      <header className="settings-header">
        <h1>器灵 · 播放列表</h1>
        <p>
          管理播放列表并控制播放；歌曲需先在曲库中添加，再在曲库窗口右键加入列表。
          关闭这个窗口不会停止播放。
        </p>
        {native && (
          <p>
            <button type="button" className="music-link" onClick={() => void invoke('qiling_music_open')}>
              打开曲库…
            </button>
          </p>
        )}
      </header>

      {!native && (
        <p className="settings-error" role="alert">
          播放列表仅应用内可用：请从器灵设定或托盘菜单打开。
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
          <button
            type="button"
            className="music-locate"
            disabled={controlsDisabled}
            onClick={locateCurrentTrack}
          >
            定位当前曲目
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
          <p className="music-note">播放只从播放列表进行：请点击下方列表中的歌曲，或在曲库中点播放。</p>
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
          可以建多份列表并调整顺序。播放某份列表后，上一首/下一首按这份列表走。
          选中列表后可定位当前曲目；右键列表名或歌曲可进行改名、删除、移出、拷贝等操作。
        </p>
        {playlists && playlists.playlists.length === 0 && !creatingPlaylist && (
          <p className="music-empty">还没有播放列表。点右侧 + 新建一份后，请到曲库窗口右键歌曲加入列表。</p>
        )}
        <ul className="music-playlist-list">
          {(playlists?.playlists ?? []).map((playlist) => (
            <li key={playlist.id} onContextMenu={(event) => openPlaylistMenu(event, playlist.id)}>
              <button
                type="button"
                className={playlist.id === selectedPlaylistId ? 'is-active' : undefined}
                disabled={controlsDisabled}
                onClick={() => {
                  setSelectedPlaylistId(playlist.id)
                  setPickedIds([])
                }}
              >
                {playlist.name}
                {playlists?.activeId === playlist.id ? ' · 正在用' : ''}
                {` · ${playlist.trackIds.length} 首`}
              </button>
            </li>
          ))}
          <li className="music-playlist-list-add">
            {creatingPlaylist ? (
              <div className="music-playlist-create-inline">
                <input
                  type="text"
                  value={playlistName}
                  maxLength={120}
                  disabled={!native || controlsDisabled}
                  placeholder="新列表名称"
                  aria-label="新列表名称"
                  autoFocus
                  onChange={(event) => setPlaylistName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') submitCreatePlaylist()
                    if (event.key === 'Escape') {
                      setCreatingPlaylist(false)
                      setPlaylistName('')
                    }
                  }}
                />
                <button
                  type="button"
                  disabled={controlsDisabled}
                  onClick={submitCreatePlaylist}
                >
                  确定
                </button>
                <button
                  type="button"
                  disabled={controlsDisabled}
                  onClick={() => {
                    setCreatingPlaylist(false)
                    setPlaylistName('')
                  }}
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="music-playlist-add"
                aria-label="新建播放列表"
                disabled={controlsDisabled}
                onClick={() => {
                  setCreatingPlaylist(true)
                  setPlaylistName('')
                }}
              >
                +
              </button>
            )}
          </li>
        </ul>
        {selectedPlaylist && (
          <>
            {playlistTracks.length === 0 && (
              <p className="music-empty">这份列表还是空的：请到曲库窗口右键歌曲，选择加入此列表。</p>
            )}
            <ul className="music-track-list">
              {playlistTracks.map((track, index) => (
                <li
                  key={track.id}
                  ref={(el) => {
                    if (el) trackRowRefs.current.set(track.id, el)
                    else trackRowRefs.current.delete(track.id)
                  }}
                  className={`music-track${state.trackId === track.id ? ' is-active' : ''}${
                    pickedIds.includes(track.id) ? ' is-picked' : ''
                  }`}
                  onContextMenu={(event) => openTracksMenu(event, track)}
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
                    <span className={`music-badge is-${track.kind}`}>{trackKindLabel(track.kind)}</span>
                    {!track.available && <span className="music-badge is-missing">不可用</span>}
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
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      {renameTarget && (
        <div
          className="music-dialog-backdrop"
          role="presentation"
          onClick={() => setRenameTarget(null)}
        >
          <div
            className="music-inline-dialog"
            role="dialog"
            aria-label="重命名播放列表"
            onClick={(event) => event.stopPropagation()}
          >
            <label className="music-inline-dialog-label">
              播放列表名称
              <input
                type="text"
                value={renameTarget.value}
                maxLength={120}
                autoFocus
                disabled={controlsDisabled}
                onChange={(event) =>
                  setRenameTarget({ id: renameTarget.id, value: event.target.value })
                }
                onKeyDown={(event) => {
                  if (event.key === 'Enter') confirmRenamePlaylist()
                  if (event.key === 'Escape') setRenameTarget(null)
                }}
              />
            </label>
            <div className="music-inline-dialog-actions">
              <button type="button" disabled={controlsDisabled} onClick={confirmRenamePlaylist}>
                确定
              </button>
              <button type="button" disabled={controlsDisabled} onClick={() => setRenameTarget(null)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {contextMenu?.kind === 'playlist' && (
        <div
          className="music-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          role="menu"
          onClick={(event) => event.stopPropagation()}
        >
          <p className="music-context-heading">播放列表</p>
          <ul>
            <li>
              <button
                type="button"
                role="menuitem"
                onClick={() => startRenamePlaylist(contextMenu.playlistId)}
              >
                改名…
              </button>
            </li>
            <li>
              <button
                type="button"
                role="menuitem"
                onClick={() => deletePlaylist(contextMenu.playlistId)}
              >
                删除播放列表
              </button>
            </li>
          </ul>
        </div>
      )}
      {contextMenu?.kind === 'tracks' && (
        <div
          className="music-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          role="menu"
          onClick={(event) => event.stopPropagation()}
        >
          <p className="music-context-heading">已选 {contextMenu.trackIds.length} 首</p>
          <ul>
            <li>
              <button
                type="button"
                role="menuitem"
                onClick={() => removeTracksFromList(contextMenu.playlistId, contextMenu.trackIds)}
              >
                将所选移出列表
              </button>
            </li>
            {copyTargets.length > 0 && (
              <>
                <li className="music-context-submenu-label">拷贝到其他列表</li>
                {copyTargets.map((playlist) => (
                  <li key={playlist.id}>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => copyTracksTo(playlist.id, contextMenu.trackIds)}
                    >
                      {playlist.name}
                    </button>
                  </li>
                ))}
              </>
            )}
          </ul>
        </div>
      )}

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
    </main>
  )
}