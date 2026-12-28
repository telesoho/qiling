/**
 * 播放列表的运行时契约。
 *
 * 列表本体由 Rust 持久化在应用配置目录（`music-playlists.json`），只保存
 * 曲库 track id 与顺序。前端负责展示、调用命令，以及把当前活动列表解析成
 * 播放队列。
 */
import { invoke } from '@tauri-apps/api/core'
import type { MusicLibraryView, MusicTrackView } from './musicLibrary'
import { loadMusicLibrary } from './musicLibrary'

export interface MusicPlaylist {
  id: string
  name: string
  trackIds: string[]
  createdAt: number
  updatedAt: number
}

export interface MusicPlaylistView {
  playlists: MusicPlaylist[]
  activeId: string | null
  storageDir: string
}

export const PLAYLIST_ERRORS: Record<string, string> = {
  music_playlist_full: '播放列表数量已满。',
  music_playlist_missing: '这个播放列表已经不在了。',
  music_playlist_tracks_full: '这个播放列表的歌曲太多了。',
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function parsePlaylist(value: unknown): MusicPlaylist | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || !record.id) return null
  if (typeof record.name !== 'string') return null
  const trackIds = Array.isArray(record.trackIds)
    ? record.trackIds.filter((id): id is string => typeof id === 'string' && Boolean(id))
    : []
  return {
    id: record.id,
    name: record.name,
    trackIds,
    createdAt: numberOr(record.createdAt, 0),
    updatedAt: numberOr(record.updatedAt, 0),
  }
}

export function parseMusicPlaylistView(value: unknown): MusicPlaylistView | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (!Array.isArray(record.playlists)) return null
  const playlists: MusicPlaylist[] = []
  for (const item of record.playlists) {
    const playlist = parsePlaylist(item)
    if (playlist) playlists.push(playlist)
  }
  return {
    playlists,
    activeId: typeof record.activeId === 'string' && record.activeId ? record.activeId : null,
    storageDir: typeof record.storageDir === 'string' ? record.storageDir : '',
  }
}

async function invokePlaylists(command: string, args?: Record<string, unknown>): Promise<MusicPlaylistView> {
  const view = parseMusicPlaylistView(await invoke<unknown>(command, args))
  if (!view) throw new Error('music_library_invalid')
  return view
}

export async function loadMusicPlaylists(): Promise<MusicPlaylistView> {
  return invokePlaylists('qiling_music_playlists_get')
}

export async function createMusicPlaylist(name: string): Promise<MusicPlaylistView> {
  return invokePlaylists('qiling_music_playlist_create', { name })
}

export async function renameMusicPlaylist(id: string, name: string): Promise<MusicPlaylistView> {
  return invokePlaylists('qiling_music_playlist_rename', { id, name })
}

export async function deleteMusicPlaylist(id: string): Promise<MusicPlaylistView> {
  return invokePlaylists('qiling_music_playlist_delete', { id })
}

export async function setActiveMusicPlaylist(id: string | null): Promise<MusicPlaylistView> {
  return invokePlaylists('qiling_music_playlist_set_active', { id })
}

export async function addTracksToPlaylist(id: string, trackIds: string[]): Promise<MusicPlaylistView> {
  return invokePlaylists('qiling_music_playlist_add_tracks', { id, trackIds })
}

export async function removeTrackFromPlaylist(
  id: string,
  trackId: string,
): Promise<MusicPlaylistView> {
  return invokePlaylists('qiling_music_playlist_remove_track', { id, trackId })
}

export async function reorderPlaylistTrack(
  id: string,
  trackId: string,
  toIndex: number,
): Promise<MusicPlaylistView> {
  return invokePlaylists('qiling_music_playlist_reorder', { id, trackId, toIndex })
}

/** 活动播放列表里仍在曲库中的曲目，按列表顺序。没有活动列表时返回 null。 */
export function tracksForActivePlaylist(
  library: MusicLibraryView,
  playlists: MusicPlaylistView | null,
): MusicTrackView[] | null {
  if (!playlists?.activeId) return null
  const playlist = playlists.playlists.find((item) => item.id === playlists.activeId)
  if (!playlist) return null
  const byId = new Map(library.tracks.map((track) => [track.id, track]))
  return playlist.trackIds
    .map((id) => byId.get(id))
    .filter((track): track is MusicTrackView => Boolean(track))
}

/** 播放队列：只来自活动播放列表。没有活动列表时抛出 music_playlist_none。 */
export async function loadPlaybackLibrary(): Promise<MusicLibraryView> {
  const library = await loadMusicLibrary()
  const playlists = await loadMusicPlaylists()
  const queued = tracksForActivePlaylist(library, playlists)
  if (!queued) throw new Error('music_playlist_none')
  return { ...library, tracks: queued }
}
