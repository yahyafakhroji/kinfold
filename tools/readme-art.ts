// Draws the pictures in README.md, one file per theme, into assets/readme:
// `bun tools/readme-art.ts` rewrites them, and `--check` exits 1 when a file
// differs from what this program draws. Every picture is made of the same two
// things: a line is an agent or a machine, the dot is a memory.
//
// The banner has a line for each agent that can recall memory, counted from the
// install profiles. The dot swings across them and back, and each line it
// touches lights up and fades behind it.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { builtProfiles } from '../src/plugins/agents/install-profiles'
import { recallOf } from './gen-agent-table'
import { HEADLINE_1, HEADLINE_2, type Lettering, WORDMARK } from './readme-art-lettering'

export const ART_DIR = join(import.meta.dir, '..', 'assets', 'readme')
export const THEMES = ['light', 'dark'] as const
export type Theme = (typeof THEMES)[number]

/** Recall p95 per runner, from docs/performance.md; a test compares the two. */
export const RECALL_P95_MS: ReadonlyArray<readonly [string, number]> = [['Linux', 33], ['Windows', 41], ['macOS', 63]]

interface Palette {
  ink: string
  /** A line the memory has not reached. */
  idle: string
  accent: string
}

/** The text colours and line greys of GitHub's own light and dark pages, and one accent. */
const PALETTES: Readonly<Record<Theme, Palette>> = {
  light: { ink: '#1f2328', idle: '#d1d9e0', accent: '#5b3df5' },
  dark: { ink: '#f0f6fc', idle: '#2f3742', accent: '#9d8bff' },
}

const FONT = `font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans',Helvetica,Arial,sans-serif"`

const round = (value: number, digits = 2): number => Number(value.toFixed(digits))

/** `to` laid over `from` at `share`, from 0 to 1. */
function mix(from: string, to: string, share: number): string {
  const channel = (hex: string, at: number): number => Number.parseInt(hex.slice(at, at + 2), 16)
  return `#${[1, 3, 5].map((at) => Math.round(channel(from, at) + (channel(to, at) - channel(from, at)) * share).toString(16).padStart(2, '0')).join('')}`
}

const svg = (width: number, height: number, label: string, body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${label}">\n${body}\n</svg>\n`

const line = (x: number, y: number, height: number, fill: string, width = 8): string =>
  `<rect x="${round(x - width / 2)}" y="${y}" width="${width}" height="${height}" rx="${width / 2}" fill="${fill}"/>`

const dot = (x: number, y: number, r: number, fill: string): string => `<circle cx="${round(x)}" cy="${y}" r="${r}" fill="${fill}"/>`

const lettering = (text: Lettering, x: number, baseline: number, fill: string): string =>
  `<path transform="translate(${round(x)} ${baseline})" fill="${fill}" d="${text.path}"/>`

/** The mark: a memory between two agents. Drawn in a square of `size`. */
function mark(x: number, y: number, size: number, { ink, accent }: Palette): string {
  return `<g transform="translate(${x} ${y}) scale(${round(size / 120, 4)})">${line(12, 0, 120, ink, 20)}${line(108, 0, 120, ink, 20)}${dot(60, 60, 25, accent)}</g>`
}

function renderLogo(theme: Theme): string {
  const palette = PALETTES[theme]
  const size = 44
  const gap = 14
  return svg(Math.ceil(size + gap + WORDMARK.width), 56, 'Kinfold', [mark(0, 6, size, palette), lettering(WORDMARK, size + gap, 44, palette.ink)].join('\n'))
}

const SWING_SECONDS = 9
/** How long a line takes to settle and then to fade after the dot leaves it, in percent of the loop. */
const SETTLE = 3.5
const FADE = 30
const GROWTH = 0.28
const DOT_FRAMES = 16
/** The loop is entered here, so the first frame already shows most lines lit. */
const HEAD_START_SECONDS = 3.4

type Frames = ReadonlyArray<readonly [at: number, css: string]>

const keyframes = (name: string, frames: Frames): string => `@keyframes ${name}{${frames.map(([at, css]) => `${round(at)}%{${css}}`).join('')}}`

/** Digits kept from cos and acos, whose last digit differs between systems and would change the files. */
const TRIG_DIGITS = 6

/** When a pendulum that sets off at 0% and turns at 50% passes `share` of the way across. */
const passesAt = (share: number): number => round((50 * Math.acos(1 - 2 * share)) / Math.PI, TRIG_DIGITS)

function dotFrames(distance: number): Frames {
  return Array.from({ length: DOT_FRAMES * 2 + 1 }, (_, step) => {
    const swing = round((1 - Math.cos((Math.PI * step) / DOT_FRAMES)) / 2, TRIG_DIGITS)
    return [(50 * step) / DOT_FRAMES, `transform:translateX(${round(swing * distance, 1)}px)`] as const
  })
}

/** One line's colour and height over the loop, from the time since the dot last touched it. */
function lineFrames(share: number, { ink, idle, accent }: Palette): Frames {
  const there = passesAt(share)
  const back = 100 - there
  const touches = [there - 100, back - 100, there, back]
  const look = (at: number): string => {
    const since = at - Math.max(...touches.filter((touch) => touch <= at + 1e-9))
    if (since >= SETTLE) return `fill:${mix(idle, ink, Math.max(0, 1 - (since - SETTLE) / FADE))};transform:none`
    return `fill:${mix(accent, ink, since / SETTLE)};transform:scaleY(${round(1 + GROWTH * (1 - since / SETTLE))})`
  }
  const before = 1.2
  const times = touches.flatMap((touch) => [touch - before, touch, touch + SETTLE, touch + SETTLE + FADE]).filter((at) => at > 0 && at < 100)
  const inner = [...new Set(times)].sort((a, b) => a - b).map((at) => [at, look(at)] as const)
  // The last frame is the first one, so the loop has no seam.
  return [[0, look(0)], ...inner, [100, look(0)]]
}

export function renderBanner(theme: Theme): string {
  const palette = PALETTES[theme]
  const count = builtProfiles().filter((profile) => recallOf(profile) !== 'none').length
  const [left, right, centre] = [70, 770, 420]
  const at = (index: number): number => index / (count - 1)
  const lines = Array.from({ length: count }, (_, index) => line(left + at(index) * (right - left), 30, 130, palette.ink).replace('<rect ', `<rect class="l" style="animation-name:l${index}" `))
  const style = [
    '<style>',
    '.l{transform-box:fill-box;transform-origin:center}',
    '@media (prefers-reduced-motion: no-preference){',
    `.l,.d{animation:d ${SWING_SECONDS}s linear -${HEAD_START_SECONDS}s infinite}`,
    keyframes('d', dotFrames(right - left)),
    ...lines.map((_, index) => keyframes(`l${index}`, lineFrames(at(index), palette))),
    '}',
    '</style>',
  ]
  const words = [HEADLINE_1, HEADLINE_2].map((text, row) => lettering(text, centre - text.width / 2, 244 + row * 48, palette.ink))
  const label = `${HEADLINE_1.text} ${HEADLINE_2.text}`
  return svg(840, 312, label, [...style, ...lines, dot(left, 95, 15, palette.accent).replace('<circle ', '<circle class="d" '), ...words].join('\n'))
}

function renderEncrypted(theme: Theme): string {
  const { ink, accent } = PALETTES[theme]
  return svg(240, 110, 'A memory held between closed rows of lines', [...[70, 88, 106, 134, 152, 170].map((x) => line(x, 15, 80, ink)), dot(120, 55, 9, accent)].join('\n'))
}

function renderRecall(theme: Theme): string {
  const { ink, accent } = PALETTES[theme]
  const label = `Recall at p95: ${RECALL_P95_MS.map(([runner, ms]) => `${runner} ${ms} ms`).join(', ')}`
  const rows = RECALL_P95_MS.map(([runner, ms], index) => {
    const y = 25 + index * 30
    const end = 78 + ms * 1.6
    const text = (x: number, anchor: string, content: string): string => `<text x="${round(x)}" y="${y + 5}" ${FONT} font-size="14" fill="${ink}" text-anchor="${anchor}">${content}</text>`
    return `${text(66, 'end', runner)}<rect x="78" y="${y - 4}" width="${round(end - 78)}" height="8" rx="4" fill="${ink}"/>${dot(end, y, 7, accent)}${text(end + 13, 'start', `${ms} ms`)}`
  })
  return svg(240, 110, label, rows.join('\n'))
}

function renderDevices(theme: Theme): string {
  const { ink, idle, accent } = PALETTES[theme]
  const links = `<path d="M120 55H50M120 55l66-34M120 55l66 34" fill="none" stroke="${idle}" stroke-width="4"/>`
  return svg(240, 110, 'Three machines joined to one hub', [links, line(50, 30, 50, ink), line(186, 2, 38, ink), line(186, 70, 38, ink), dot(120, 55, 15, accent)].join('\n'))
}

const STEPS = ['You|work', 'Secrets|removed', 'Notes|written', 'Stored|encrypted', 'Next agent|recalls'] as const

function renderSteps(theme: Theme): string {
  const { ink, idle, accent } = PALETTES[theme]
  const [first, step] = [60, 130]
  const marks = STEPS.map((words, index) => {
    const x = first + index * step
    const text = words.split('|').map((word, row) => `<text x="${x}" y="${94 + row * 24}" ${FONT} font-size="19" font-weight="600" fill="${ink}" text-anchor="middle">${word}</text>`)
    return `${index === STEPS.length - 1 ? dot(x, 35, 15, accent) : line(x, 10, 50, ink)}${text.join('')}`
  })
  const label = STEPS.map((words) => words.replace('|', ' ')).join(', then ')
  return svg(640, 128, label, [`<rect x="${first}" y="33" width="${step * (STEPS.length - 1)}" height="4" fill="${idle}"/>`, ...marks].join('\n'))
}

/** Every picture with its file name, both themes. */
export function renderArt(): ReadonlyArray<readonly [name: string, svg: string]> {
  const pictures = { logo: renderLogo, banner: renderBanner, encrypted: renderEncrypted, recall: renderRecall, devices: renderDevices, steps: renderSteps }
  return Object.entries(pictures).flatMap(([name, render]) => THEMES.map((theme) => [`${name}-${theme}.svg`, render(theme)] as const))
}

if (import.meta.main) {
  const art = renderArt()
  if (process.argv.includes('--check')) {
    const stale = art.filter(([name, content]) => !existsSync(join(ART_DIR, name)) || readFileSync(join(ART_DIR, name), 'utf8').replaceAll('\r\n', '\n') !== content)
    if (stale.length > 0) {
      console.error(`assets/readme is out of date (${stale.map(([name]) => name).join(', ')}); run \`bun tools/readme-art.ts\``)
      process.exitCode = 1
    }
  } else {
    mkdirSync(ART_DIR, { recursive: true })
    for (const [name, content] of art) writeFileSync(join(ART_DIR, name), content)
    console.log(`wrote ${art.length} pictures to assets/readme`)
  }
}
