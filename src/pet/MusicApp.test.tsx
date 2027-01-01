import { beforeEach, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import MusicApp from './MusicApp'

describe('曲库窗口', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
        clear: () => {},
        key: () => null,
        length: 0,
      },
      configurable: true,
    })
  })

  it('renders the empty library outside the app', () => {
    const page = renderToStaticMarkup(<MusicApp />)
    expect(page).toContain('器灵 · 曲库')
    expect(page).toContain('曲库仅应用内可用')
    expect(page).not.toContain('正在播放')
    expect(page).not.toContain('新建列表')
    expect(page).toContain('添加本地音乐…')
    expect(page).toContain('播放请在播放列表窗口进行')
    expect(page).toContain('添加网络歌曲…')
    expect(page).toContain('正在读取曲库…')
  })
})