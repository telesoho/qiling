import { describe, expect, it } from 'vitest'
import { parseMusicPlaylistView, tracksForActivePlaylist } from './musicPlaylists'
import type { MusicLibraryView } from './musicLibrary'

const library: MusicLibraryView = {
  tracks: [
    {
      id: 'a',
      kind: 'local',
      name: 'A',
      location: '/a.mp3',
      addedAt: 1,
      mime: 'audio/mpeg',
      available: true,
      cached: false,
      cacheBytes: 0,
    },
    {
      id: 'b',
      kind: 'local',
      name: 'B',
      location: '/b.mp3',
      addedAt: 2,
      mime: 'audio/mpeg',
      available: true,
      cached: false,
      cacheBytes: 0,
    },
  ],
  cache: { files: 0, bytes: 0 },
  storageDir: '/data',
}

describe('播放列表契约', () => {
  it('parses playlists and drops bad entries', () => {
    const parsed = parseMusicPlaylistView({
      playlists: [
        { id: 'pl-1', name: '夜跑', trackIds: ['b', 'a', 3], createdAt: 1, updatedAt: 2 },
        { id: '', name: '坏的' },
      ],
      activeId: 'pl-1',
      storageDir: '/data',
    })
    expect(parsed?.playlists).toHaveLength(1)
    expect(parsed?.playlists[0].trackIds).toEqual(['b', 'a'])
    expect(parsed?.activeId).toBe('pl-1')
  })

  it('resolves the active playlist against the library order', () => {
    const queued = tracksForActivePlaylist(library, {
      playlists: [
        { id: 'pl-1', name: '夜跑', trackIds: ['b', 'missing', 'a'], createdAt: 0, updatedAt: 0 },
      ],
      activeId: 'pl-1',
      storageDir: '/data',
    })
    expect(queued?.map((track) => track.id)).toEqual(['b', 'a'])
    expect(tracksForActivePlaylist(library, { playlists: [], activeId: null, storageDir: '' })).toBeNull()
  })
})
