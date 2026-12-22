// Rendering to the G2 display (576×288), built on the firmware's native widgets.
//
// The whole point of this module is to LEAN ON the glasses firmware instead of
// fighting it. Three layouts, each a set of absolutely-positioned containers the
// firmware draws and (crucially) scrolls itself:
//
//   • 'text'   — one full-screen text container (boot). Simple.
//   • 'list'   — a fixed header strip + a native ListContainerProperty. The
//                firmware moves the selection highlight on scroll with no
//                per-tick re-render, and reports the row via listEvent. The
//                strip is one line unless the layout asks for more rows (a
//                prompt's question or command, which must be read to answer).
//   • 'scroll' — a fixed header strip + a firmware-SCROLLED text body + a fixed
//                footer strip. This is the session / voice / confirm screen, and
//                every message screen (setup, error): the strips keep the title
//                and the gesture hint on screen whatever the body's length.
//                When the body content overflows its height, the firmware
//                scrolls it smoothly on swipe (the "Text: basic" feel); the app
//                only ever hears SCROLL_TOP / SCROLL_BOTTOM *boundary* events.
//
// The one hard rule that keeps native scrolling smooth: NEVER rebuild the page
// while the wearer is scrolling a body. rebuildPageContainer resets the scroll
// position. So every steady-state change is an in-place `textContainerUpgrade`
// of a single container (header, body, or footer independently) — we diff each
// container against what's on screen and only push the ones that changed. A full
// rebuild happens exactly when the LAYOUT KIND changes (text↔list↔scroll) or a
// native list's items change (the SDK can't mutate list items in place).
//
// All writes flow through one serialized, coalescing pump so BLE frames never
// overlap and a burst of renders collapses to the latest state.

import {
  CreateStartUpPageContainer,
  ImageContainerProperty,
  ImageRawDataUpdate,
  ImageRawDataUpdateResult,
  ListContainerProperty,
  ListItemContainerProperty,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
} from '@evenrealities/even_hub_sdk'
import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { LIVE_BODY_BYTES } from './config'
import { NOTICE_H, STRIP_IMG_H, STRIP_IMG_W, STRIP_PARTS, noticeGreys, stripParts, type StripImages, type StripLines } from './strip-image'

// ─── Firmware-supported glyph vocabulary ─────────────────────────────────────
// The G2 firmware ships a single LVGL font. It has ASCII, Latin-1 (U+00A1–00FF),
// arrows, box-drawing, block elements, a subset of geometric shapes, and a few
// symbols — but NO emoji and NO dingbats. So ✓ ✗ ⚠ ⚙ 🎤 🗄 ⎋ ⌫ … › all render as
// nothing. Everything the HUD draws comes from this vetted set instead.
export const HUD = {
  RUN: '●', //  running / live (filled circle, U+25CF)
  IDLE: '○', //  idle (open circle, U+25CB)
  ATTN: '!', //  needs-you (plain ASCII, always safe)
  TOOL: '◆', //  a tool_use line (filled diamond, U+25C6)
  DONE: '◇', //  a result line (open diamond, U+25C7)
  SYS: '☉', //  a system / lifecycle line (sun, U+2609)
  USER: '»', //  an echoed user message (guillemet, U+00BB — Latin-1)
  SEND: '▶', //  a quick-send / play (right triangle, U+25B6)
  STOP: '■', //  interrupt (filled square, U+25A0)
  GO: '▶', //  "enter submenu" affordance
  BACK: '←', //  back (left arrow, U+2190)
  CUR: '●', //  the currently-applied model / mode
  SEP: '·', //  field separator (middle dot, U+00B7 — Latin-1)
  ELL: '...', //  truncation marker (real … is unsupported)
} as const

const W = 576
const H = 288
// Every SDK page call is raced against this timeout: the pump is serialized, so
// ONE bridge promise that never settles (a BLE hiccup, the app backgrounded
// mid-call) would otherwise wedge `busy` forever and freeze the HUD for the rest
// of the session while the panel kept working. A timeout is treated as a failed
// apply: the state mirror is invalidated so the next render retries from scratch.
const BRIDGE_CALL_TIMEOUT_MS = 4000
// The header / footer strips are single-line text containers. The firmware draws
// a scrollbar on ANY text container whose content overflows its height, and one
// line of the (proportional) firmware font is ~26px tall — so a strip must be
// tall enough that a line clears its height AND its top+bottom padding, or the
// header and footer sprout a scrollbar. This height leaves comfortable margin.
const STRIP_H = 42
// Each further line of a taller list header (see `headerRows`), and the most a
// header may take: the list below it still needs room for a few rows.
const LINE_H = 27
const MAX_HEADER_ROWS = 3
// Firmware caps per native list, both validated on (re)build — an over-cap page
// is REJECTED WHOLE and the screen silently keeps its old contents. Rows beyond
// 20 are dropped; item text is clamped by UTF-8 BYTES (a 64-char row holding
// multi-byte HUD glyphs would blow a byte-measured firmware buffer even though
// its char count looks fine — same trap as the text-container caps below).
export const MAX_LIST_ITEMS = 20
const MAX_ITEM_BYTES = 63
// The firmware validates a text container by its UTF-8 BYTE length, not its
// character count. The documented caps are ~1000 bytes for a (re)build and ~2000
// for an in-place upgrade — but our HUD glyphs (● ◆ » · → …) are 2–3 bytes each,
// so a 1000-CHAR body can be ~1500 bytes and get silently rejected (the build
// no-ops, freezing the display). Every text-container body is byte-clamped to
// this single conservative ceiling, so a render can never be dropped.
const BODY_BYTE_CAP = 980

// Container IDs are stable per layout; the CAPTURE container is always id 1.
const BODY_ID = 1
const HDR_ID = 2
const FTR_ID = 3
// Between the image strip and the body: the gap between the strip's boxes.
const STRIP_GAP = 4
const IMG_L_ID = 4 // a notice
const IMG_S_ID = 5 // the strip's status
const IMG_T_ID = 6 // the strip's mark and settings
// The strip's image containers, by STRIP_PARTS index.
const STRIP_IMGS = [[IMG_T_ID, 'imgt'], [IMG_S_ID, 'imgs']] as const
// Image strips fall back to text strips after this many failed image updates
// in a row, for the rest of the run.
const IMAGE_FAILURES_MAX = 2

export type Layout =
  | { kind: 'text'; content: string }
  | ListLayout
  | { kind: 'scroll'; header: string; body: string; footer: string }
  | StripLayout
  | StripListLayout
  /** A small boxed notice in the top-left corner of an otherwise blank
   *  screen. */
  | { kind: 'notice'; text: string }

/** A firmware-scrolled body under a two-line strip drawn as two images (see
 *  strip-image.ts): `status` and `settings` are its boxes' lines. Where images
 *  fail, it is shown as a `scroll` layout instead (`imageStrips` turns false). */
export interface StripLayout {
  kind: 'strip'
  status: StripLines
  settings: StripLines
  /** Size the settings box to its text rather than the fixed width. */
  fitSettings?: boolean
  body: string
  /** A boxed text line under the body, for state that must show at once (a
   *  text update takes tens of milliseconds, a strip image hundreds). */
  footer?: string
}

/** A native list under the image strip; `key` as in ListLayout. Where images
 *  fail, it is shown as a `list` layout instead. */
export interface StripListLayout {
  kind: 'stripList'
  status: StripLines
  settings: StripLines
  fitSettings?: boolean
  items: string[]
  key?: string
}
/** A native list under a header strip. `headerRows` makes the strip taller
 *  (default one line). `key` names what the list IS: a different key rebuilds
 *  the page even when the rows read the same, so one prompt's Allow / Deny is
 *  never silently reused as the next one's. */
export interface ListLayout {
  kind: 'list'
  header: string
  items: string[]
  headerRows?: number
  key?: string
}

export class GlassesDisplay {
  private started = false
  private busy = false
  private pending: { layout: Layout; dim: number; draft?: object } | null = null
  private paintedDraft?: object
  private draftPaintedAt = 0
  /** The brightness the page being applied is drawn at (see render). */
  private dim = 1
  /** The text containers' brightness level now (0-4; 4 after any rebuild). */
  private curTextLevel = 4

  // What is currently on screen, per container, so we can diff and upgrade only
  // what changed. `kind` gates whether a change is an upgrade or a full rebuild.
  private kind: Layout['kind'] | null = null
  private curText = '' // 'text' body
  private curHeader = '' // 'list' / 'scroll' header
  private curBody = '' // 'scroll' body
  private curFooter = '' // 'scroll' footer
  private curItemsSig = '' // 'list' items signature
  private curItems: string[] = [] // 'list' items as applied (clamped), for tap resolution
  private curStrip = '' // 'strip' lines as drawn
  private curHasFooter = false // a 'strip' page with a footer box
  private curImg: Record<number, Uint8Array> = {} // 'strip' images as applied, by container id
  private imageFailures = 0
  private noImages = false

  /** Fired after every full (re)build of a native list — the firmware resets its
   *  selection highlight to row 0 then, so the owner must resync any tracked
   *  index or a later row-0 tap (whose index protobuf drops) fires a stale row. */
  onListRebuild: (() => void) | null = null
  /** The newest requested layout has reached the device. */
  onPainted: (() => void) | null = null
  /** Recompute the current layout with native text geometry. */
  onImageFallback: (() => void) | null = null
  /** Distinguish a missing or refusing host from a slow startup that can still land. */
  unavailable = false

  constructor(private readonly bridge: EvenAppBridge) {}

  /** Whether `strip` layouts are drawn as images. False once image updates
   *  have failed, after which they show as text strips (a shorter body). */
  get imageStrips(): boolean {
    return !this.noImages
  }

  /** The item labels of the native list currently on the glasses, exactly as
   *  applied (clamped) — what listEvent.currentSelectItemName echoes back. */
  get listItems(): readonly string[] {
    return this.curItems
  }

  /** Whether the native list on the glasses RIGHT NOW is `layout`'s: same rows,
   *  same header height, same key. False while its build is still on its way
   *  over BLE, and after one that failed — so a caller can tell a tap on this
   *  list from a tap on whatever is still under the wearer's finger. */
  showsList(layout: ListLayout): boolean {
    return (this.kind === 'list' || this.kind === 'stripList') && this.curItemsSig === listPlan(layout).sig
  }

  /** Create the initial page (a text screen). Call once before anything else —
   *  the host takes no other page call until it exists. Raced against the same
   *  timeout as every other call, so a startup page stuck on BLE can't stall
   *  boot, yet one that lands late still counts: renders queue meanwhile (the
   *  latest wins) and paint the moment it does. Resolves whether it's up yet. */
  async init(initial = ''): Promise<boolean> {
    if (this.started) return true
    const content = clampBytes(initial, BODY_BYTE_CAP, 'head')
    const created = this.bridge
      .createStartUpPageContainer(
        new CreateStartUpPageContainer({ containerTotalNum: 1, textObject: [textBox(BODY_ID, 'display', content, full())] }),
      )
      .then(async (r) => {
        if (r === StartUpPageCreateResult.invalid) {
          // A WebView reload leaves the previous page alive. The same result is
          // possible without a host: verify once, using the known-valid startup
          // layout, before letting the render pump issue any more calls.
          const ok = await this.bridge.rebuildPageContainer(new RebuildPageContainer({
            containerTotalNum: 1, textObject: [textBox(BODY_ID, 'display', content, full())],
          }))
          if (!ok) {
            this.unavailable = true
            return false
          }
        } else if (r !== StartUpPageCreateResult.success) {
          this.unavailable = true
          console.warn(`[glasses] createStartUpPageContainer failed (result ${r}) — nothing will render`)
          return false
        }
        this.started = true
        this.kind = 'text'
        this.curText = content
        void this.pump() // whatever was rendered while the page was pending
        return true
      })
      .catch((err) => {
        this.unavailable = true
        console.error('[glasses] createStartUpPageContainer failed:', err)
        return false
      })
    const ok = await this.timed(created)
    if (ok === null) console.warn('[glasses] createStartUpPageContainer timed out — renders queue until it lands')
    return ok === true
  }

  /** Queue a screen. Coalesced (only the latest wins) and serialized (no BLE
   *  overlap). `dim` below 1 draws it fainter, for a fade-out: text
   *  containers take the nearest of their five brightness levels, the strip
   *  images their greys scaled; native lists and borders have no brightness. */
  render(layout: Layout, dim = 1, draft?: object): void {
    if (draft !== this.paintedDraft) this.paintedDraft = undefined
    this.pending = { layout, dim, draft }
    void this.pump()
  }

  /** Has this exact draft been continuously visible long enough to act on? */
  showsDraft(draft: object, guardMs: number): boolean {
    return this.paintedDraft === draft && performance.now() - this.draftPaintedAt >= guardMs
  }

  private async pump(): Promise<void> {
    if (!this.started || this.busy || !this.pending) return
    this.busy = true
    const { layout, dim, draft } = this.pending
    this.pending = null
    this.dim = dim
    try {
      // Brightening (a wake during a fade) is immediate: the text, which
      // takes tens of milliseconds, comes back to full before the strip
      // images, which take hundreds. Dimming goes after the layout.
      if (Math.round(this.dim * 4) > this.curTextLevel) await this.applyTextDim()
      await this.apply(layout)
      await this.applyTextDim()
      if (this.kind && !this.pending) {
        if (draft && draft !== this.paintedDraft) {
          this.paintedDraft = draft
          this.draftPaintedAt = performance.now()
        }
        this.onPainted?.()
      }
    } catch (err) {
      this.invalidate()
      console.error('[glasses] render failed:', err)
    } finally {
      this.busy = false
      if (this.pending) void this.pump()
    }
  }

  private async apply(layout: Layout): Promise<void> {
    switch (layout.kind) {
      case 'text':
        return this.applyText(layout.content)
      case 'list':
        return this.applyList(layout)
      case 'scroll':
        return this.applyScroll(layout.header, layout.body, layout.footer)
      case 'strip':
        return this.noImages
          ? this.applyScroll(`${layout.status[0]} ${HUD.SEP} ${layout.settings[0]}`, layout.body, layout.footer ?? layout.status[1])
          : this.applyStrip(layout)
      case 'notice':
        return this.noImages ? this.applyText(layout.text) : this.applyNotice(layout.text)
      case 'stripList':
        return this.noImages
          ? this.applyList({ kind: 'list', header: `${layout.status[0]} ${HUD.SEP} ${layout.settings.join(` ${HUD.SEP} `)}`, items: layout.items, key: layout.key })
          : this.applyStripList(layout)
    }
  }

  // ── notice (a small boxed line over a blank screen) ───────────────────
  private async applyNotice(text: string): Promise<void> {
    if (this.kind !== 'notice') {
      // An empty text box below the notice takes the input.
      const ok = await this.rebuild({
        containerTotalNum: 2,
        textObject: [textBox(BODY_ID, 'body', '', { x: 0, y: NOTICE_H + STRIP_GAP, w: W, h: H - NOTICE_H - STRIP_GAP }, { capture: 1 })],
        imageObject: [
          new ImageContainerProperty({ xPosition: 0, yPosition: 0, width: STRIP_IMG_W, height: NOTICE_H, containerID: IMG_L_ID, containerName: 'imgl' }),
        ],
      })
      if (!ok) return this.imageFailed()
      this.kind = 'notice'
      this.curImg = {}
      this.curStrip = ''
    }
    if (this.curStrip === text) return
    try {
      if (await this.sendImage(IMG_L_ID, 'imgl', noticeGreys(text))) {
        this.curStrip = text
        this.imageFailures = 0
      }
    } catch (err) {
      console.error('[glasses] notice draw failed:', err)
      this.imageFailed()
    }
  }

  // ── text ───────────────────────────────────────────────────────────────
  private async applyText(raw: string): Promise<void> {
    const content = clampBytes(hudSafe(raw), BODY_BYTE_CAP, 'head')
    if (this.kind !== 'text') {
      if (!(await this.rebuild({ containerTotalNum: 1, textObject: [textBox(BODY_ID, 'display', content, full())] }))) return
      this.kind = 'text'
      this.curText = content
      return
    }
    if (content === this.curText) return
    if (await this.upgrade(BODY_ID, 'display', content)) this.curText = content
  }

  // ── list (fixed header + native list) ──────────────────────────────────
  private async applyList(layout: ListLayout): Promise<void> {
    const { items, rows, sig: itemsSig } = listPlan(layout)
    const stripH = STRIP_H + (rows - 1) * LINE_H
    const hdr = hudSafe(layout.header).slice(0, 200)

    if (this.kind !== 'list' || itemsSig !== this.curItemsSig) {
      // Items can't be mutated in place — (re)build the whole page.
      const ok = await this.rebuild({
        containerTotalNum: 2,
        // A thin header strip, then the framed native list — the same frame as the
        // scroll body, so the list is clearly set off from the header above it.
        textObject: [textBox(HDR_ID, 'hdr', hdr, strip(0, stripH), { capture: 0 })],
        listObject: [
          new ListContainerProperty({
            xPosition: 0,
            yPosition: stripH + 4,
            width: W,
            height: H - stripH - 4,
            containerID: BODY_ID,
            containerName: 'list',
            isEventCapture: 1,
            borderWidth: FRAME.width,
            borderColor: FRAME.color,
            borderRadius: FRAME.radius,
            paddingLength: 6,
            itemContainer: new ListItemContainerProperty({
              itemCount: items.length,
              itemWidth: 0, // auto-fill
              isItemSelectBorderEn: 1,
              itemName: items,
            }),
          }),
        ],
      })
      if (!ok) return
      this.kind = 'list'
      this.curHeader = hdr
      this.curItemsSig = itemsSig
      this.curItems = items
      this.curBody = ''
      this.curFooter = ''
      this.onListRebuild?.() // firmware highlight is back at row 0 now
      return
    }
    // Same items, header text changed → upgrade only the header strip (keeps the
    // firmware's current row highlight; a rebuild would reset it to the top).
    if (hdr !== this.curHeader) {
      if (await this.upgrade(HDR_ID, 'hdr', hdr)) this.curHeader = hdr
    }
  }

  // ── scroll (fixed header + firmware-scrolled body + fixed footer) ───────
  private async applyScroll(header: string, body: string, footer: string): Promise<void> {
    const hdr = hudSafe(header).slice(0, 200)
    const ftr = hudSafe(footer).slice(0, 200)
    const b = clampBytes(hudSafe(body), BODY_BYTE_CAP, 'tail')

    if (this.kind !== 'scroll') {
      // First build of a scroll page uses the rebuild cap (1000) for the body.
      // Three bands: a thin header strip, the FRAMED (bordered) scroll body that
      // owns the whole middle, and a thin footer strip. The body's frame is what
      // sets it apart from the header/footer so the regions never run together.
      const ok = await this.rebuild({
        containerTotalNum: 3,
        textObject: [
          textBox(HDR_ID, 'hdr', hdr, strip(0, STRIP_H), { capture: 0 }),
          textBox(BODY_ID, 'body', b, { x: 0, y: STRIP_H + 2, w: W, h: H - 2 * STRIP_H - 4, pad: 8 }, { capture: 1, frame: true }),
          textBox(FTR_ID, 'ftr', ftr, strip(H - STRIP_H, STRIP_H), { capture: 0 }),
        ],
      })
      if (!ok) return
      this.kind = 'scroll'
      this.curHeader = hdr
      this.curBody = b
      this.curFooter = ftr
      return
    }
    // Steady state: upgrade each container independently, only if it changed.
    // Upgrading the header/footer never disturbs the body's native scroll; the
    // body is only upgraded when its text actually changes (i.e. while live —
    // history keeps a frozen body, so this diff skips it and scroll stays put).
    if (hdr !== this.curHeader) {
      if (await this.upgrade(HDR_ID, 'hdr', hdr)) this.curHeader = hdr
    }
    if (b !== this.curBody) {
      if (await this.upgrade(BODY_ID, 'body', b)) this.curBody = b
    }
    if (ftr !== this.curFooter) {
      if (await this.upgrade(FTR_ID, 'ftr', ftr)) this.curFooter = ftr
    }
  }

  // ── strip (image strip + firmware-scrolled body) ───────────────────────
  private async applyStrip(layout: StripLayout): Promise<void> {
    const b = clampBytes(hudSafe(layout.body), BODY_BYTE_CAP, 'tail')
    const footer = layout.footer === undefined ? undefined : hudSafe(layout.footer).slice(0, 200)
    const withFooter = footer !== undefined
    if (this.kind !== 'strip' || withFooter !== this.curHasFooter) {
      // Image containers are created empty and filled by updateImageRawData.
      const bodyY = STRIP_IMG_H + STRIP_GAP
      const bodyH = H - bodyY - (withFooter ? STRIP_H + STRIP_GAP : 0)
      const ok = await this.rebuild({
        containerTotalNum: withFooter ? 4 : 3,
        textObject: [
          textBox(BODY_ID, 'body', b, { x: 0, y: bodyY, w: W, h: bodyH, pad: 8 }, { capture: 1, frame: true }),
          ...(withFooter ? [textBox(FTR_ID, 'ftr', footer, { x: 0, y: H - STRIP_H, w: W, h: STRIP_H, pad: 6 }, { capture: 0, frame: true })] : []),
        ],
        imageObject: stripImageBoxes(),
      })
      if (!ok) return this.imageFailed()
      this.kind = 'strip'
      this.curHasFooter = withFooter
      this.curBody = b
      this.curFooter = footer ?? ''
      this.curImg = {}
      this.curStrip = ''
    } else {
      // The footer first: it holds the state the wearer acts on.
      if (withFooter && footer !== this.curFooter) {
        if (await this.upgrade(FTR_ID, 'ftr', footer)) this.curFooter = footer
      }
      if (b !== this.curBody) {
        if (await this.upgrade(BODY_ID, 'body', b)) this.curBody = b
      }
    }
    // The body goes first, so text lands before the slower image sends.
    await this.paintStrip(layout.status, layout.settings, layout.fitSettings)
  }

  // ── stripList (image strip + native list) ──────────────────────────────
  private async applyStripList(layout: StripListLayout): Promise<void> {
    const { items, sig } = listPlan({ kind: 'list', header: '', items: layout.items, key: layout.key })
    if (this.kind !== 'stripList' || sig !== this.curItemsSig) {
      // Items can't be mutated in place, and a rebuild blanks the images.
      const ok = await this.rebuild({
        containerTotalNum: 3,
        listObject: [
          new ListContainerProperty({
            xPosition: 0,
            yPosition: STRIP_IMG_H + STRIP_GAP,
            width: W,
            height: H - STRIP_IMG_H - STRIP_GAP,
            containerID: BODY_ID,
            containerName: 'list',
            isEventCapture: 1,
            borderWidth: FRAME.width,
            borderColor: FRAME.color,
            borderRadius: FRAME.radius,
            paddingLength: 6,
            itemContainer: new ListItemContainerProperty({
              itemCount: items.length,
              itemWidth: 0,
              isItemSelectBorderEn: 1,
              itemName: items,
            }),
          }),
        ],
        imageObject: stripImageBoxes(),
      })
      if (!ok) return this.imageFailed()
      this.kind = 'stripList'
      this.curItemsSig = sig
      this.curItems = items
      this.curBody = ''
      this.curImg = {}
      this.curStrip = ''
      this.onListRebuild?.() // firmware highlight is back at row 0 now
    }
    await this.paintStrip(layout.status, layout.settings, layout.fitSettings)
  }

  /** Bring the page's text containers to the brightness `dim` asks for. */
  private async applyTextDim(): Promise<void> {
    const level = Math.round(this.dim * 4)
    if (level === this.curTextLevel) return
    const boxes: [number, string, string][] =
      this.kind === 'scroll'
        ? [[HDR_ID, 'hdr', this.curHeader], [BODY_ID, 'body', this.curBody], [FTR_ID, 'ftr', this.curFooter]]
        : this.kind === 'list'
          ? [[HDR_ID, 'hdr', this.curHeader]]
          : this.kind === 'text'
            ? [[BODY_ID, 'display', this.curText]]
            : this.kind === 'strip'
              ? [[BODY_ID, 'body', this.curBody], ...(this.curHasFooter ? [[FTR_ID, 'ftr', this.curFooter] as [number, string, string]] : [])]
              : []
    for (const [id, name, content] of boxes) {
      if (!(await this.upgrade(id, name, content, level))) return
    }
    this.curTextLevel = level
  }

  /** Draw the strip and send the images whose pixels changed, the one with
   *  the status text first: that is what a screen is known by, and what
   *  changes. All are drawn before any is sent, so they land back to back. A
   *  newer layout waiting in the queue stops it before a send: text is never
   *  held up behind an image, and that layout repaints the strip. */
  private async paintStrip(status: StripLines, settings: StripLines, fitSettings = false): Promise<void> {
    const sig = [...status, ...settings, fitSettings, this.dim].join('\n')
    if (sig === this.curStrip) return
    let strip: StripImages
    try {
      strip = await stripParts(status, settings, fitSettings, this.dim)
    } catch (err) {
      console.error('[glasses] image strip draw failed:', err)
      this.imageFailed()
      return
    }
    for (const i of [strip.lead, 1 - strip.lead]) {
      const [id, name] = STRIP_IMGS[i]
      if (sameBytes(this.curImg[id], strip.greys[i])) continue
      // Text waiting behind this (a transcript, a status) goes first; the
      // strip is repainted when that layout applies.
      if (this.pending) return
      if (!(await this.sendImage(id, name, strip.greys[i]))) return
      this.curImg[id] = strip.greys[i]
    }
    this.curStrip = sig
    this.imageFailures = 0 // every image landed
  }

  /** Send one drawn strip image. A failure invalidates the page; repeated
   *  failures switch strips to text for the rest of the run. */
  private async sendImage(id: number, name: string, greys: Uint8Array): Promise<boolean> {
    let result: ImageRawDataUpdateResult | null = null
    try {
      result = await this.timed(
        this.bridge.updateImageRawData(new ImageRawDataUpdate({ containerID: id, containerName: name, imageData: Array.from(greys) })),
      )
    } catch (err) {
      console.error(`[glasses] image strip ${name} failed:`, err)
    }
    if (result !== null && ImageRawDataUpdateResult.isSuccess(result)) return true
    console.warn(`[glasses] updateImageRawData(${name}) failed (${result ?? 'timed out'})`)
    this.imageFailed()
    return false
  }

  private imageFailed(): void {
    this.invalidate()
    this.imageFailures += 1
    if (this.imageFailures >= IMAGE_FAILURES_MAX) {
      console.warn('[glasses] image strips off for this run; using text strips')
      this.noImages = true
      this.onImageFallback?.()
    }
  }

  // ── low-level bridge calls ─────────────────────────────────────────────
  // Both return whether the write was APPLIED; the callers commit their state
  // mirror only then. On a rejection or a timed-out bridge promise the mirror is
  // instead invalidated, so the next render diffs against nothing and repaints
  // the page from scratch — without this, one dropped write desyncs the mirror
  // from the glass and every later diff "already matches", freezing the HUD.
  private async rebuild(config: ConstructorParameters<typeof RebuildPageContainer>[0]): Promise<boolean> {
    this.invalidate() // no tap can use the old row map while the page is being replaced
    const ok = await this.timed(this.bridge.rebuildPageContainer(new RebuildPageContainer(config)))
    // A `false` here means the firmware validated the page away (usually an
    // oversize container) and the screen silently kept its old contents.
    if (ok !== true) {
      console.warn('[glasses] rebuildPageContainer rejected/timed out — layout not applied')
      this.invalidate()
    } else this.curTextLevel = 4 // a rebuilt page's text is at the default brightness
    return ok === true
  }

  private async upgrade(containerID: number, containerName: string, content: string, textColor?: number): Promise<boolean> {
    const ok = await this.timed(this.bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID, containerName, content, textColor })))
    if (ok !== true) {
      console.warn(`[glasses] textContainerUpgrade(${containerName}) rejected/timed out — content not applied`)
      this.invalidate()
    }
    return ok === true
  }

  /** Race a bridge write against BRIDGE_CALL_TIMEOUT_MS (null = timed out). */
  private timed<T>(p: Promise<T>): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout>
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), BRIDGE_CALL_TIMEOUT_MS) })
    return Promise.race([p, timeout]).catch((err) => {
      console.warn('[glasses] bridge call failed:', err)
      return null
    }).finally(() => clearTimeout(timer))
  }

  /** Forget what's on screen so the next render rebuilds the page from scratch. */
  private invalidate(): void {
    this.paintedDraft = undefined
    this.kind = null
    this.curText = ''
    this.curHeader = ''
    this.curBody = ''
    this.curFooter = ''
    this.curItemsSig = ''
    this.curItems = []
    this.curImg = {}
    this.curStrip = ''
  }

  /** The system's exit dialog was over the page and has gone. The host clears
   *  the page under it, so the next render rebuilds it. Image updates can stay
   *  refused from then on (seen on Even App 2.2.7), so one more refusal is
   *  enough to switch the strips to text. */
  reclaim(): void {
    this.invalidate()
    this.imageFailures = IMAGE_FAILURES_MAX - 1
  }

  /** Tear down the glasses page (exit the app). 0 = exit immediately;
   *  1 = system exit-confirm dialog — Even Hub requires 1 on the root page. */
  async shutdown(exitMode = 0): Promise<void> {
    try {
      await this.bridge.shutDownPageContainer(exitMode)
    } catch {
      /* best effort */
    }
  }
}

/** A list layout as it goes on the glass: its rows clamped to the firmware's
 *  caps, its header's height in rows, and the signature a rebuild is keyed on.
 *  The height is geometry and the key is identity, so both are in it. (Rows
 *  hold no newline — whitespace is collapsed — so it is a safe separator.) */
function listPlan(layout: ListLayout): { items: string[]; rows: number; sig: string } {
  const items = (layout.items.length ? layout.items : ['(none)'])
    .slice(0, MAX_LIST_ITEMS)
    .map(listItemText)
  const rows = Math.max(1, Math.min(Math.trunc(layout.headerRows ?? 1) || 1, MAX_HEADER_ROWS))
  return { items, rows, sig: [rows, layout.key ?? '', ...items].join('\n') }
}

/** The item name the native list can store and echo back with a tap. */
export function listItemText(label: string): string {
  return clampBytes(hudSafe(label).replace(/\s+/g, ' '), MAX_ITEM_BYTES, 'head')
}

// ─── container geometry helpers ──────────────────────────────────────────────
type Box = { x: number; y: number; w: number; h: number; pad?: number }

const full = (): Box => ({ x: 0, y: 0, w: W, h: H, pad: 10 })
const strip = (y: number, h: number): Box => ({ x: 0, y, w: W, h, pad: 6 })

// The one frame style shared by every scroll body and native list — a subtle
// rounded border. It's what visually SEPARATES the scrollable region from the
// header above and the footer below, so the three bands never blur together.
// (borderColor is a 0–15 gray; 0 is invisible, 15 white — 8 reads as a hairline.)
export const FRAME = { width: 1, color: 8, radius: 8 } as const

function sameBytes(a: Uint8Array | undefined, b: Uint8Array): boolean {
  return a !== undefined && a.length === b.length && a.every((v, i) => v === b[i])
}

function imageBox(id: number, name: string, x: number, w: number): ImageContainerProperty {
  return new ImageContainerProperty({ xPosition: x, yPosition: 0, width: w, height: STRIP_IMG_H, containerID: id, containerName: name })
}

/** The strip's image containers, empty until paintStrip fills them. */
function stripImageBoxes(): ImageContainerProperty[] {
  return STRIP_IMGS.map(([id, name], i) => imageBox(id, name, STRIP_PARTS[i].x, STRIP_PARTS[i].w))
}

function textBox(
  id: number,
  name: string,
  content: string,
  box: Box,
  opts: { capture?: 0 | 1; frame?: boolean } = {},
): TextContainerProperty {
  return new TextContainerProperty({
    xPosition: box.x,
    yPosition: box.y,
    width: box.w,
    height: box.h,
    containerID: id,
    containerName: name,
    content,
    isEventCapture: opts.capture ?? 1,
    paddingLength: box.pad ?? 6,
    borderWidth: opts.frame ? FRAME.width : 0,
    borderColor: opts.frame ? FRAME.color : 0,
    borderRadius: opts.frame ? FRAME.radius : 0,
  })
}

// ─── pure text helpers (unit-testable, no SDK) ───────────────────────────────

/** Collapse whitespace and clip to `max`, adding a trailing ellipsis if clipped. */
export function clip(text: string, max: number, ell = '…'): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - ell.length))}${ell}` : clean
}

const ENCODER = new TextEncoder()
/** UTF-8 byte length of a string (what the firmware measures its caps against). */
export function byteLen(s: string): number {
  return ENCODER.encode(s).length
}
/**
 * Truncate `s` to at most `maxBytes` UTF-8 bytes without splitting a multibyte
 * char. `keep:'tail'` retains the END (newest transcript output); `keep:'head'`
 * retains the START (a header-first text screen). A no-op when already within.
 */
export function clampBytes(s: string, maxBytes: number, keep: 'head' | 'tail' = 'head'): string {
  if (byteLen(s) <= maxBytes) return s
  const points = Array.from(s)
  if (keep === 'tail') points.reverse()
  let used = 0
  let count = 0
  for (const point of points) {
    used += byteLen(point)
    if (used > maxBytes) break
    count++
  }
  const kept = points.slice(0, count)
  return (keep === 'tail' ? kept.reverse() : kept).join('')
}

/**
 * The last screenful of streaming text, for the rolling live view. A leading `…`
 * marks that earlier text scrolled off the top. Used for the voice interim and
 * as a char-level fallback tail.
 */
export function liveTail(text: string, tailChars = LIVE_BODY_BYTES): string {
  const clean = text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trimStart()
  if (clean.length <= tailChars) return clean
  return `${HUD.ELL}${clean.slice(clean.length - tailChars)}`
}

/** What the firmware font lacks, and what stands in for it. A glyph it has no
 *  entry for is dropped without a trace, so a command's backticks went missing
 *  from its permission prompt and left a different command; a `✓` or `⚠`
 *  took its meaning with it. Backtick, U+2011, `µ` and the marks below draw
 *  nothing in the simulator (0.9.5, 2026-12-21). It does draw dashes, curly
 *  quotes and `…`, which older notes on the font call missing: ASCII is right
 *  on both. */
const FOLDS: [RegExp, string][] = [
  [/[‐‑‒–—―]/g, '-'],
  [/[‘’`]/g, "'"],
  [/[“”]/g, '"'],
  [/…/g, '...'],
  [/[\u00a0\u2009\u202f]/g, ' '],
  [/[µμ]/g, 'u'],
  [/[✓✔✅☑]/g, '√'],
  [/[✗✘✕✖❌]/g, 'x'],
  [/⚠/g, '!'],
  [/[▸►‣➜➤]/g, '▶'],
  [/[◦▪]/g, '·'],
  [/[\ufe0e\ufe0f\u200b]/g, ''],
]

/** Fold `s` into glyphs the firmware font has. Everything written to a text
 *  container or a list goes through it here, on its way out; fold earlier only
 *  where the text is measured, or compared with what is on the glass. (The
 *  image strip is drawn with a real font and needs none of this.) */
export function hudSafe(s: string): string {
  return FOLDS.reduce((t, [from, to]) => t.replace(from, to), s)
}

// ─── Firmware font metrics ───────────────────────────────────────────────────
// The font is proportional: `l` is 4 px wide and `m` 16, so a char count says
// little about where a line wraps (a strip holds 56 chars of one text and 64 of
// another). These are its advance widths in px, measured in the simulator on
// 2026-11-19 from runs of 24 of each printable ASCII glyph; lines of known text
// came out within 2% of what they predict. Real hardware may differ a little.
const ADVANCES: [number, string][] = [
  [4, "l:!'|"],
  [5, 'ijI.,;/\\ '],
  [6, 't"()'],
  [7, 'fr1[]'],
  [8, 'J{}*'],
  [9, 'kzL_'],
  [10, 'ceosEFT-=+<>^'],
  [11, 'abdghnpquvxyCS2'],
  [12, 'BDGHKNOPQRUZ03456789?$'],
  [13, 'AVXY'],
  [14, '#%'],
  [15, 'w&'],
  [16, 'mMW~'],
  [17, '@'],
]
const ADVANCE = new Map<string, number>(ADVANCES.flatMap(([px, chars]) => [...chars].map((c): [string, number] => [c, px])))
/** For what wasn't measured: accented letters and the HUD's own glyphs. */
const DEFAULT_ADVANCE = 12
/** What one row of a header / footer strip holds: its 564 px inside the
 *  padding, less a margin for the measuring. */
const STRIP_TEXT_PX = 552
/** What one row of the session body holds: its 560 px inside the padding,
 *  less the same margin. */
const BODY_TEXT_PX = 548

/** The width of `s` in the firmware font, in px. */
export function textWidth(s: string): number {
  let px = 0
  for (const c of s) px += ADVANCE.get(c) ?? DEFAULT_ADVANCE
  return px
}

/** The rows `text` takes in a header strip (or rows `rowPx` wide). Wrapped at
 *  spaces only, where the firmware may also break after punctuation, so this
 *  never counts too few; a word wider than a row is broken across rows. */
export function stripRows(text: string, rowPx = STRIP_TEXT_PX): number {
  let rows = 1
  let used = 0
  for (const word of text.split(' ')) {
    const px = textWidth(word)
    const need = used ? px + textWidth(' ') : px
    if (used + need <= rowPx) {
      used += need
      continue
    }
    if (used) rows++ // the word starts a new row…
    rows += Math.floor(Math.max(0, px - 1) / rowPx) // …and may fill more than one
    used = px ? ((px - 1) % rowPx) + 1 : 0
  }
  return rows
}

/** The rows one line of `text` takes in the session body. */
export function bodyRows(text: string): number {
  return stripRows(text, BODY_TEXT_PX)
}

/** Whether `text` fits on one row of a header strip. */
export function fitsStripRow(text: string): boolean {
  return textWidth(text) <= STRIP_TEXT_PX
}
