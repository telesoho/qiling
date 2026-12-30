import { LinePhase, Mood } from '../pet/states'

export interface PetLine {
  phase: LinePhase
  text: string
  mood: Mood
  /** HTTP 客户端。器灵自己发的台词没有这一项。 */
  source?: string
}

export const idleLine: PetLine = { phase: 'idle', text: '', mood: 'neutral' }

const KEY = 'qiling.line'

/** 当前桌宠台词。外部客户端的思考和空闲只能改自己占着的那一句。 */
let shown: PetLine = { ...idleLine }

function moodOf(value: unknown): Mood {
  return value === 'up' || value === 'down' ? value : 'neutral'
}

function phaseOf(value: unknown): LinePhase {
  return value === 'thinking' || value === 'say' ? value : 'idle'
}

function sourceOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function sanitizeLine(value: Partial<PetLine> | null | undefined): PetLine {
  const source = sourceOf(value?.source)
  return {
    phase: phaseOf(value?.phase),
    text: typeof value?.text === 'string' ? value.text : '',
    mood: moodOf(value?.mood),
    ...(source ? { source } : {}),
  }
}

/**
 * 一条共享台词，后到的事件不能随便盖掉别人。
 * 任何来源的「说」都会接手；带 source 的「思考」「空闲」只在当前没有主人、
 * 已经空闲、或主人就是自己时生效。器灵内部事件没有 source，照常生效。
 */
export function nextPetLine(current: PetLine, incoming: Partial<PetLine>): PetLine {
  const event = sanitizeLine(incoming)
  if (!event.source || event.phase === 'say') return event
  const owner = current.source ?? ''
  if (!owner || current.phase === 'idle' || owner === event.source) return event
  return current
}

function remember(line: PetLine): PetLine {
  shown = line
  try {
    localStorage.setItem(KEY, JSON.stringify(shown))
  } catch {
    // private mode
  }
  return shown
}

export function readLine(): PetLine {
  if (typeof window !== 'undefined') {
    const params = new URLSearchParams(window.location.search)
    const phase = params.get('phase')
    if (phase === 'thinking' || phase === 'say' || phase === 'idle') {
      return sanitizeLine({ phase, text: params.get('text') ?? '', mood: moodOf(params.get('mood')) })
    }
  }
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return { ...idleLine }
    return sanitizeLine(JSON.parse(raw) as Partial<PetLine>)
  } catch {
    return { ...idleLine }
  }
}

export function initialPetLine(isNative: boolean): PetLine {
  return isNative ? { ...idleLine } : readLine()
}

export function publishLine(line: PetLine): void {
  const next = nextPetLine(shown, line)
  if (next === shown) return
  remember(next)
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('qiling-line'))
}

export function subscribeLine(onChange: (line: PetLine) => void): () => void {
  const pull = () => onChange(shown)
  window.addEventListener('qiling-line', pull)
  let stop: (() => void) | undefined
  let cancelled = false
  void import('@tauri-apps/api/event')
    .then(({ listen }) => listen<PetLine>('qiling-line', (event) => {
      const next = nextPetLine(shown, event.payload)
      if (next === shown) return
      remember(next)
      onChange(shown)
    }))
    .then((unlisten) => {
      if (cancelled) unlisten()
      else stop = unlisten
    })
    .catch(() => {})
  return () => {
    cancelled = true
    window.removeEventListener('qiling-line', pull)
    stop?.()
  }
}
