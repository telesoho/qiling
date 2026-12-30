import { beforeEach, describe, expect, it } from 'vitest'
import { idleLine, initialPetLine, nextPetLine, publishLine } from './line'

describe('pet speech line startup', () => {
  beforeEach(() => {
    const values = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
        clear: () => values.clear(),
      },
    })
  })

  it('does not replay the persisted line when the native pet starts', () => {
    publishLine({ phase: 'say', text: '上次的回答', mood: 'neutral' })

    expect(initialPetLine(true)).toEqual(idleLine)
  })

  it('keeps the stored preview line in browser mode', () => {
    publishLine({ phase: 'say', text: '浏览器预览', mood: 'up' })

    expect(initialPetLine(false)).toEqual({
      phase: 'say',
      text: '浏览器预览',
      mood: 'up',
    })
  })
})

describe('shared line ownership', () => {
  const douyin = { phase: 'say' as const, text: '谢谢礼物。', mood: 'up' as const, source: 'douyin-live' }
  const thinking = { phase: 'thinking' as const, text: '', mood: 'neutral' as const, source: 'siju' }

  it('keeps a finished douyin line when siju is still thinking', () => {
    expect(nextPetLine(douyin, thinking)).toBe(douyin)
    expect(nextPetLine(douyin, { phase: 'idle', text: '', mood: 'neutral', source: 'siju' })).toBe(douyin)
  })

  it('lets siju speak after douyin, and lets siju think once it owns the line', () => {
    const spoken = nextPetLine(douyin, {
      phase: 'say',
      text: '红方略优。',
      mood: 'up',
      source: 'siju',
    })
    expect(spoken).toMatchObject({ phase: 'say', text: '红方略优。', source: 'siju' })
    expect(nextPetLine(spoken, thinking)).toMatchObject({ phase: 'thinking', source: 'siju' })
  })

  it('shows siju thinking while the pet is idle', () => {
    expect(nextPetLine(idleLine, thinking)).toMatchObject({ phase: 'thinking', source: 'siju' })
  })

  it('still applies the pet\'s own thinking and idle', () => {
    expect(nextPetLine(douyin, { phase: 'thinking', text: '', mood: 'neutral' })).toEqual({
      phase: 'thinking',
      text: '',
      mood: 'neutral',
    })
    expect(nextPetLine(douyin, idleLine)).toEqual(idleLine)
  })
})
