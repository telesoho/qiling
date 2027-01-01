import React from 'react'
import ReactDOM from 'react-dom/client'
import BubbleApp from './pet/BubbleApp'
import MusicApp from './pet/MusicApp'
import PlaylistApp from './pet/PlaylistApp'
import PacksApp from './pet/PacksApp'
import PetApp from './pet/PetApp'
import SettingsApp from './pet/SettingsApp'
import './index.css'

type Shell = 'pet' | 'bubble' | 'settings' | 'packs' | 'music' | 'playlists'

const HASH_SHELLS: Record<string, Shell> = {
  '#bubble': 'bubble',
  '#settings': 'settings',
  '#packs': 'packs',
  '#music': 'music',
  '#playlists': 'playlists',
}

function shellFromHash(): Shell | null {
  return HASH_SHELLS[window.location.hash] ?? null
}

async function shell(): Promise<Shell> {
  const fromHash = shellFromHash()
  if (fromHash) return fromHash
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    const { getCurrentWindow } = await import('@tauri-apps/api/window')
    const label = getCurrentWindow().label
    if (label === 'bubble') return 'bubble'
    if (label === 'settings') return 'settings'
    if (label === 'packs') return 'packs'
    if (label === 'music') return 'music'
    if (label === 'playlists') return 'playlists'
  }
  return 'pet'
}

function view(kind: Shell): JSX.Element {
  if (kind === 'bubble') return <BubbleApp />
  if (kind === 'settings') return <SettingsApp />
  if (kind === 'packs') return <PacksApp />
  if (kind === 'music') return <MusicApp />
  if (kind === 'playlists') return <PlaylistApp />
  return <PetApp />
}

async function boot() {
  const kind = await shell()
  if (kind === 'pet' || kind === 'bubble') document.documentElement.classList.add('pet-window')
  document.title =
    kind === 'settings'
      ? '设定'
      : kind === 'packs'
        ? '器灵 · 角色资源包'
        : kind === 'music'
          ? '器灵 · 曲库'
          : kind === 'playlists'
            ? '器灵 · 播放列表'
            : '器灵'
  ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
    <React.StrictMode>{view(kind)}</React.StrictMode>
  )
}

void boot()