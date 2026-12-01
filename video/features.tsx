import React, { useId, type CSSProperties, type ReactNode } from 'react'
import { useCurrentFrame, useVideoConfig } from 'remotion'
import { cubicBezier, dspring } from 'egaki/video'
import {
  ACCENT,
  ACCENT_SOFT,
  BG,
  FG,
  LINE,
  MONO,
  MUTED,
  SANS,
  SERIF,
  IN,
  OUT,
  clamp01,
  round,
  useSeconds,
  useSectionDuration,
  CommandText,
  Cursor,
  ZeleMark,
  Terminal,
  type TermStep,
} from './components'

// Textless feature video for X (no captions, no audio). Each scene is a world in
// 1920x1080 coordinates filmed by a camera that eases through keys without stopping.

type Pt = [number, number]

const INOUT = cubicBezier(0.65, 0, 0.35, 1)
const FONT = 26
const CHAR_W = FONT * 0.6
const LH = FONT * 1.62
// Terminal title bar (64) + body padding (34).
const TERM_BODY = 98
const GREEN = '#86efac'
const PAPER = '#f6f5f2'
const INK = '#141414'

function rowY(termTop: number, row: number) {
  return termTop + TERM_BODY + row * LH + LH / 2
}

function colX(termLeft: number, col: number) {
  return termLeft + 34 + col * CHAR_W
}

function quad(p0: Pt, c: Pt, p1: Pt, s: number): Pt {
  const u = 1 - s
  return [u * u * p0[0] + 2 * u * s * c[0] + s * s * p1[0], u * u * p0[1] + 2 * u * s * c[1] + s * s * p1[1]]
}

function cubic(p0: Pt, p1: Pt, p2: Pt, p3: Pt, s: number): Pt {
  const u = 1 - s
  const a = u * u * u
  const b = 3 * u * u * s
  const c = 3 * u * s * s
  const d = s * s * s
  return [a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0], a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]]
}

function qd(p0: Pt, c: Pt, p1: Pt) {
  return `M${p0[0]} ${p0[1]} Q${c[0]} ${c[1]} ${p1[0]} ${p1[1]}`
}

function cd(p0: Pt, p1: Pt, p2: Pt, p3: Pt) {
  return `M${p0[0]} ${p0[1]} C${p1[0]} ${p1[1]} ${p2[0]} ${p2[1]} ${p3[0]} ${p3[1]}`
}

/** Eased 0→1 progress of a span that starts at `start` and lasts `dur` seconds. */
function seg(t: number, start: number, dur: number, ease = OUT) {
  return ease(clamp01((t - start) / dur))
}

/** Back-out with a small overshoot, for icons, checks and chips. */
function pop(t: number, start: number, dur = 0.45) {
  const s = clamp01((t - start) / dur)
  const c1 = 1.9
  return s === 0 ? 0 : 1 + (c1 + 1) * Math.pow(s - 1, 3) + c1 * Math.pow(s - 1, 2)
}

// ---------------------------------------------------------------------------
// Camera: monotone cubic through keys, handheld drift and a slow push on top.
// ---------------------------------------------------------------------------

type CamKey = { t: number; x: number; y: number; z: number }
type Axis = 'x' | 'y' | 'z'

function tangent(keys: CamKey[], i: number, k: Axis) {
  if (i === 0 || i === keys.length - 1) return 0
  const p = keys[i - 1]
  const c = keys[i]
  const n = keys[i + 1]
  const d0 = (c[k] - p[k]) / (c.t - p.t)
  const d1 = (n[k] - c[k]) / (n.t - c.t)
  if (d0 * d1 <= 0) return 0
  const m = (d0 + d1) / 2
  return Math.sign(m) * Math.min(Math.abs(m), 3 * Math.min(Math.abs(d0), Math.abs(d1)))
}

function camAt(keys: CamKey[], t: number, k: Axis) {
  if (t <= keys[0].t) return keys[0][k]
  const last = keys[keys.length - 1]
  if (t >= last.t) return last[k]
  let i = 0
  while (t > keys[i + 1].t) i++
  const a = keys[i]
  const b = keys[i + 1]
  const h = b.t - a.t
  const s = (t - a.t) / h
  const m0 = tangent(keys, i, k) * h
  const m1 = tangent(keys, i + 1, k) * h
  const s2 = s * s
  const s3 = s2 * s
  return (2 * s3 - 3 * s2 + 1) * a[k] + (s3 - 2 * s2 + s) * m0 + (-2 * s3 + 3 * s2) * b[k] + (s3 - s2) * m1
}

type Side = 'left' | 'right' | 'up' | 'down' | 'none'
const DIR: Record<Side, Pt> = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1], none: [0, 0] }
const SLIDE = 380

/** A scene: slides in from `enter`, slides out toward `exit`, filmed by `keys`. */
function Shot({ keys, enter = 'none', exit = 'none', children }: { keys: CamKey[]; enter?: Side; exit?: Side; children: ReactNode }) {
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  const total = useSectionDuration()
  const t = frame / fps
  const inP = enter === 'none' ? 1 : OUT(clamp01(t / 0.7))
  const outP = exit === 'none' ? 0 : IN(clamp01((frame - (total - 0.38 * fps)) / (0.38 * fps)))
  const dx = DIR[enter][0] * SLIDE * (1 - inP) + DIR[exit][0] * SLIDE * outP
  const dy = DIR[enter][1] * SLIDE * (1 - inP) + DIR[exit][1] * SLIDE * outP
  // Keep some opacity at the seams so cuts never dip to black.
  const opacity = (enter === 'none' ? 1 : 0.3 + 0.7 * clamp01(t / 0.25)) * (1 - 0.7 * outP)
  const blur = 10 * (1 - inP) + 10 * outP

  const cx = camAt(keys, t, 'x') + Math.sin(t * 0.9) * 6
  const cy = camAt(keys, t, 'y') + Math.cos(t * 0.7) * 5
  const z = camAt(keys, t, 'z') * (1 + 0.006 * t)
  const rot = Math.sin(t * 0.6) * 0.25

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        overflow: 'hidden',
        opacity,
        filter: blur > 0.05 ? `blur(${round(blur)}px)` : undefined,
        transform: `translate(${round(dx)}px, ${round(dy)}px)`,
        willChange: 'transform, filter, opacity',
      }}
    >
      <div
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          width: 1920,
          height: 1080,
          transformOrigin: `${round(cx)}px ${round(cy)}px`,
          transform: `translate(${round(960 - cx)}px, ${round(540 - cy)}px) scale(${round(z)}) rotate(${round(rot)}deg)`,
          willChange: 'transform',
        }}
      >
        {children}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

function At({ x, y, children, style }: { x: number; y: number; children: ReactNode; style?: CSSProperties }) {
  return <div style={{ position: 'absolute', left: x, top: y, ...style }}>{children}</div>
}

/** Centered on a point, for things that fly. */
function Float({ p, scale = 1, opacity = 1, rotate = 0, children }: { p: Pt; scale?: number; opacity?: number; rotate?: number; children: ReactNode }) {
  return (
    <div
      style={{
        position: 'absolute',
        left: round(p[0]),
        top: round(p[1]),
        transform: `translate(-50%, -50%) scale(${round(scale)}) rotate(${round(rotate)}deg)`,
        opacity,
        willChange: 'transform',
      }}
    >
      {children}
    </div>
  )
}

/** Accent tile with the zele logo, or a plain envelope when it stands for an email. */
function MailTile({ size = 64, glow = 1, logo }: { size?: number; glow?: number; logo?: boolean }) {
  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: size * 0.26,
        background: ACCENT,
        display: 'grid',
        placeItems: 'center',
        boxShadow: `0 0 ${round(44 * glow)}px rgba(56,189,248,${round(0.55 * glow)})`,
        flexShrink: 0,
      }}
    >
      {logo ? (
        <ZeleMark size={size * 0.66} color={BG} />
      ) : (
        <svg width={size * 0.58} height={size * 0.58} viewBox="0 0 24 24" fill="none" stroke={BG} strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="5" width="18" height="14" rx="2.5" />
          <path d="M4 7l8 6 8-6" />
        </svg>
      )}
    </div>
  )
}

function Chip({ children, size = FONT }: { children: ReactNode; size?: number }) {
  return (
    <div
      style={{
        fontFamily: MONO,
        fontSize: size,
        color: ACCENT,
        padding: '8px 16px',
        borderRadius: 12,
        background: 'rgba(12,22,30,0.95)',
        border: '1.5px solid rgba(56,189,248,0.6)',
        boxShadow: `0 0 40px rgba(56,189,248,0.35)`,
        whiteSpace: 'nowrap',
      }}
    >
      {children}
    </div>
  )
}

/** Expanding ring that marks an arrival. */
function Ring({ p, t, start, size = 90, color = ACCENT }: { p: Pt; t: number; start: number; size?: number; color?: string }) {
  const s = clamp01((t - start) / 0.7)
  if (s <= 0 || s >= 1) return null
  return (
    <div
      style={{
        position: 'absolute',
        left: p[0] - size / 2,
        top: p[1] - size / 2,
        width: size,
        height: size,
        borderRadius: 999,
        border: `3px solid ${color}`,
        transform: `scale(${round(0.3 + 1.4 * OUT(s))})`,
        opacity: 1 - s,
      }}
    />
  )
}

/** A path that draws itself with `progress`, then fades with `fade`. */
function Trail({ d, progress, fade = 0, color = ACCENT, width = 3, dashed }: { d: string; progress: number; fade?: number; color?: string; width?: number; dashed?: boolean }) {
  const id = `trail${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  if (progress <= 0 || fade >= 1) return null
  const reveal = { pathLength: 1, strokeDasharray: '1 1', strokeDashoffset: round(1 - progress) }
  return (
    <svg width={1920} height={1080} style={{ position: 'absolute', left: 0, top: 0, overflow: 'visible', pointerEvents: 'none' }}>
      {dashed ? (
        <>
          <mask id={id} maskUnits="userSpaceOnUse" x={-2000} y={-2000} width={6000} height={6000}>
            <path d={d} stroke="white" strokeWidth={width + 6} fill="none" {...reveal} />
          </mask>
          <path d={d} mask={`url(#${id})`} stroke={color} strokeWidth={width} fill="none" strokeLinecap="round" strokeDasharray="3 13" opacity={round(0.9 * (1 - fade))} />
        </>
      ) : (
        <path d={d} stroke={color} strokeWidth={width} fill="none" strokeLinecap="round" opacity={round(0.85 * (1 - fade))} {...reveal} />
      )}
    </svg>
  )
}

const PANEL: CSSProperties = {
  background: 'rgba(16,18,22,0.94)',
  border: `1px solid ${LINE}`,
  borderRadius: 20,
  boxShadow: '0 30px 90px rgba(0,0,0,0.55), inset 0 1px 0 rgba(255,255,255,0.06)',
}

function TerminalAt({ x, y, steps, width, height, title = 'agent — zsh' }: { x: number; y: number; steps: TermStep[]; width: number; height: number; title?: string }) {
  return (
    <At x={x} y={y}>
      <Terminal steps={steps} width={width} height={height} fontSize={FONT} title={title} />
    </At>
  )
}

// ---------------------------------------------------------------------------
// Scene 1: free @zele.sh inbox → sign up on a website → watch → code → done
// ---------------------------------------------------------------------------

const A = { tx: 120, ty: 290, tw: 1120, th: 520, bx: 1440, by: 250, bw: 1000, bh: 600 }
const A_NODE: Pt = [1340, 120]
const A_AT = { node: 2.9, chip: 3.1, chipLand: 4.1, pwd: 4.25, click: 5.1, otp: 5.35, mail: 5.7, mailNode: 6.3, mailLand: 7.0, code: 8.3, codeLand: 9.3, success: 10.15 }

const A_STEPS: TermStep[] = [
  { cmd: 'zele inbox create signup-bot', at: 0.3, cps: 30 },
  { out: 'address: [[signup-bot@zele.sh]]\ninboxes_used: 1/10', at: 1.35 },
  { cmd: 'zele mail watch --account signup-bot@zele.sh', at: 1.9, cps: 56 },
  { spin: 'Watching INBOX every 15s', at: 2.75, until: A_AT.mailLand + 0.05, done: 'New email after 14s' },
  { out: '- from: Acme <hello@acme.dev>\n  subject: Your code is [[482913]]', at: A_AT.mailLand + 0.15 },
]

const A_CAM: CamKey[] = [
  { t: 0, x: 690, y: 560, z: 1.34 },
  { t: 1.6, x: 700, y: 556, z: 1.36 },
  { t: 2.6, x: 730, y: 548, z: 1.32 },
  { t: 3.5, x: 1290, y: 470, z: 0.78 },
  { t: 4.3, x: 1900, y: 560, z: 1.22 },
  { t: 5.1, x: 1915, y: 572, z: 1.26 },
  { t: 6.0, x: 1300, y: 450, z: 0.8 },
  { t: 6.7, x: 1180, y: 462, z: 0.83 },
  { t: 7.4, x: 700, y: 560, z: 1.26 },
  { t: 8.3, x: 690, y: 568, z: 1.29 },
  { t: 9.1, x: 1290, y: 540, z: 0.82 },
  { t: 9.9, x: 1920, y: 560, z: 1.2 },
  { t: 11.5, x: 1945, y: 552, z: 1.27 },
]

// Browser layout, relative to the browser window (56 px chrome bar included).
const FORM = { left: 200, emailTop: 56 + 220, pwdTop: 56 + 330, btnTop: 56 + 425, fieldW: 600, fieldH: 62 }
const OTP = { top: 56 + 250, box: 84, gap: 16, h: 100 }
const OTP_LEFT = (A.bw - (6 * OTP.box + 5 * OTP.gap)) / 2
const CODE = '482913'

export function InboxFlow() {
  const t = useSeconds()

  const addrFrom: Pt = [colX(A.tx, 9) + (19 * CHAR_W) / 2, rowY(A.ty, 1)]
  const addrTo: Pt = [A.bx + FORM.left + 150, A.by + FORM.emailTop + FORM.fieldH / 2]
  const addrC: Pt = [1150, 180]
  const addrS = seg(t, A_AT.chip, A_AT.chipLand - A_AT.chip, INOUT)

  const mailFrom: Pt = [A.bx + A.bw / 2, A.by]
  const mailTo: Pt = [A.tx + A.tw * 0.7, A.ty]
  const mailC1: Pt = [1760, 40]
  const mailC2: Pt = [960, 40]
  const m1 = seg(t, A_AT.mail, A_AT.mailNode - A_AT.mail, INOUT)
  const m2 = seg(t, A_AT.mailNode + 0.05, A_AT.mailLand - A_AT.mailNode - 0.05, INOUT)
  const mailP = t < A_AT.mailNode + 0.05 ? quad(mailFrom, mailC1, A_NODE, m1) : quad(A_NODE, mailC2, mailTo, m2)

  const codeFrom: Pt = [colX(A.tx, 24) + 3 * CHAR_W, rowY(A.ty, 6)]
  const codeTo: Pt = [A.bx + A.bw / 2, A.by + OTP.top + OTP.h / 2]
  const codeC: Pt = [1280, 1000]
  const codeS = seg(t, A_AT.code, A_AT.codeLand - A_AT.code, INOUT)

  const nodeIn = pop(t, A_AT.node, 0.5)

  return (
    <Shot keys={A_CAM} exit="left">
      <Trail d={qd(addrFrom, addrC, addrTo)} progress={addrS} fade={seg(t, A_AT.chipLand, 0.5)} dashed />
      <Trail d={qd(mailFrom, mailC1, A_NODE)} progress={m1} fade={seg(t, A_AT.mailLand + 0.3, 0.6)} />
      <Trail d={qd(A_NODE, mailC2, mailTo)} progress={m2} fade={seg(t, A_AT.mailLand + 0.3, 0.6)} />
      <Trail d={qd(codeFrom, codeC, codeTo)} progress={codeS} fade={seg(t, A_AT.codeLand, 0.5)} dashed />

      <TerminalAt x={A.tx} y={A.ty} steps={A_STEPS} width={A.tw} height={A.th} />
      <Browser t={t} />

      {/* zele.sh hosts the inbox; mail passes through it */}
      <Float p={A_NODE} scale={0.6 + 0.4 * nodeIn} opacity={clamp01(nodeIn)}>
        <div style={{ ...PANEL, display: 'flex', alignItems: 'center', gap: 16, padding: '14px 24px 14px 14px', border: '1px solid rgba(56,189,248,0.45)', boxShadow: `0 0 80px ${ACCENT_SOFT}` }}>
          <MailTile logo size={52} glow={0.6 + 0.8 * (1 - seg(t, A_AT.mailNode, 0.8))} />
          <div style={{ fontFamily: SERIF, fontSize: 40, color: FG, letterSpacing: '-0.02em' }}>zele.sh</div>
        </div>
      </Float>
      <Ring p={A_NODE} t={t} start={A_AT.mailNode} size={150} />
      <Ring p={mailTo} t={t} start={A_AT.mailLand} size={110} />

      {t >= A_AT.chip && t < A_AT.chipLand + 0.3 && (
        <Float
          p={quad(addrFrom, addrC, addrTo, addrS)}
          scale={1 + 0.2 * Math.sin(Math.PI * addrS) - 0.08 * addrS}
          opacity={clamp01((t - A_AT.chip) / 0.12) * (1 - seg(t, A_AT.chipLand, 0.25))}
        >
          <Chip>signup-bot@zele.sh</Chip>
        </Float>
      )}

      {t >= A_AT.mail && t < A_AT.mailLand + 0.2 && (
        <Float p={mailP} scale={(1 + 0.25 * Math.sin(Math.PI * (t < A_AT.mailNode ? m1 : m2))) * (1 - 0.5 * seg(t, A_AT.mailLand - 0.1, 0.25))} opacity={clamp01((t - A_AT.mail) / 0.15) * (1 - seg(t, A_AT.mailLand, 0.2))} rotate={-10 + 20 * ((t - A_AT.mail) / (A_AT.mailLand - A_AT.mail))}>
          <MailTile size={84} />
        </Float>
      )}

      {t >= A_AT.code && t < A_AT.codeLand + 0.25 && (
        <Float p={quad(codeFrom, codeC, codeTo, codeS)} scale={1 + 0.35 * Math.sin(Math.PI * codeS) + 0.3 * codeS} opacity={clamp01((t - A_AT.code) / 0.12) * (1 - seg(t, A_AT.codeLand, 0.2))}>
          <Chip size={40}>{CODE}</Chip>
        </Float>
      )}
    </Shot>
  )
}

function Browser({ t }: { t: number }) {
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  const otpIn = seg(t, A_AT.otp, 0.45)
  const okIn = seg(t, A_AT.success, 0.45)
  const emailFocus = t > 3.75 && t < A_AT.pwd
  const pwdFocus = t >= A_AT.pwd && t < A_AT.click
  const dots = Math.max(0, Math.min(12, Math.floor((t - A_AT.pwd - 0.05) * 30)))
  const press = t > A_AT.click && t < A_AT.click + 0.16 ? 0.97 : 1
  const ptr = seg(t, 4.2, 0.75)
  const ptrX = 780 + (FORM.left + 300 - 780) * ptr
  const ptrY = 600 + (FORM.btnTop + 32 - 600) * ptr
  const caretOn = Math.floor(frame / 15) % 2 === 0
  const check = dspring(Math.max(0, frame - (A_AT.success + 0.1) * fps), fps, 0.6, 0.35)

  return (
    <div
      style={{
        position: 'absolute',
        left: A.bx,
        top: A.by,
        width: A.bw,
        height: A.bh,
        borderRadius: 22,
        overflow: 'hidden',
        background: PAPER,
        border: `1px solid ${LINE}`,
        boxShadow: '0 40px 120px rgba(0,0,0,0.6), 0 0 140px rgba(56,189,248,0.08)',
      }}
    >
      <div style={{ height: 56, background: '#ebe9e4', display: 'flex', alignItems: 'center', padding: '0 22px', gap: 10 }}>
        {[0, 1, 2].map((i) => (
          <div key={i} style={{ width: 13, height: 13, borderRadius: 99, background: 'rgba(0,0,0,0.14)' }} />
        ))}
        <div style={{ marginLeft: 24, flex: 1, height: 34, borderRadius: 9, background: PAPER, display: 'flex', alignItems: 'center', padding: '0 16px', fontFamily: SANS, fontSize: 18, color: '#6b6b6b' }}>
          acme.dev/signup
        </div>
      </div>

      {/* form */}
      <div style={{ position: 'absolute', inset: 0, opacity: 1 - otpIn }}>
        <At x={FORM.left} y={56 + 70}>
          <div style={{ fontFamily: SERIF, fontSize: 50, color: INK, letterSpacing: '-0.02em' }}>Create your account</div>
        </At>
        <BrowserField top={FORM.emailTop} label="Email" focused={emailFocus}>
          <span style={{ color: INK, opacity: seg(t, A_AT.chipLand - 0.05, 0.15) }}>signup-bot@zele.sh</span>
          {emailFocus && t < A_AT.chipLand && <Caret on={caretOn} />}
        </BrowserField>
        <BrowserField top={FORM.pwdTop} label="Password" focused={pwdFocus}>
          <span style={{ color: INK, letterSpacing: 4 }}>{'•'.repeat(dots)}</span>
        </BrowserField>
        <At x={FORM.left} y={FORM.btnTop}>
          <div style={{ width: FORM.fieldW, height: 64, borderRadius: 12, background: INK, color: 'white', display: 'grid', placeItems: 'center', fontFamily: SANS, fontSize: 22, transform: `scale(${press})` }}>
            Create account
          </div>
        </At>
      </div>

      {/* one-time code */}
      <div style={{ position: 'absolute', inset: 0, opacity: otpIn * (1 - okIn) }}>
        <div style={{ position: 'absolute', top: 56 + 110, left: 0, right: 0, textAlign: 'center', fontFamily: SERIF, fontSize: 50, color: INK, letterSpacing: '-0.02em' }}>Enter the code</div>
        {CODE.split('').map((digit, i) => {
          const at = A_AT.codeLand + i * 0.07
          const p = pop(t, at, 0.4)
          const filled = t >= at
          const focused = !filled && (i === 0 ? t < A_AT.codeLand : t >= at - 0.07)
          return (
            <div
              key={i}
              style={{
                position: 'absolute',
                left: OTP_LEFT + i * (OTP.box + OTP.gap),
                top: OTP.top,
                width: OTP.box,
                height: OTP.h,
                borderRadius: 14,
                background: 'white',
                border: `2px solid ${filled || focused ? ACCENT : '#dedbd4'}`,
                boxShadow: filled ? '0 0 0 4px rgba(56,189,248,0.16)' : 'none',
                display: 'grid',
                placeItems: 'center',
                fontFamily: MONO,
                fontSize: 50,
                color: INK,
              }}
            >
              {filled && <span style={{ display: 'inline-block', transform: `scale(${round(0.4 + 0.6 * p)})` }}>{digit}</span>}
              {focused && i === 0 && <Caret on={caretOn} />}
            </div>
          )
        })}
      </div>

      {/* done */}
      <div style={{ position: 'absolute', inset: 0, top: 56, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 26, opacity: okIn }}>
        <div style={{ width: 128, height: 128, borderRadius: 999, background: INK, display: 'grid', placeItems: 'center', transform: `scale(${round(check)})` }}>
          <svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke={GREEN} strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 12.5l4.5 4.5L19 7.5" pathLength={1} strokeDasharray="1 1" strokeDashoffset={round(1 - seg(t, A_AT.success + 0.25, 0.5))} />
          </svg>
        </div>
        <div style={{ fontFamily: SERIF, fontSize: 54, color: INK, letterSpacing: '-0.02em' }}>Account created</div>
      </div>

      <AgentPointer x={ptrX} y={ptrY} visible={t > 4.15 && t < A_AT.otp + 0.1} opacity={1 - otpIn} ring={clamp01((t - A_AT.click) / 0.5)} />
    </div>
  )
}

function Caret({ on }: { on: boolean }) {
  return <span style={{ display: 'inline-block', width: 2, height: 28, background: INK, marginLeft: 1, verticalAlign: -5, opacity: on ? 1 : 0 }} />
}

function BrowserField({ top, label, focused, children }: { top: number; label: string; focused: boolean; children: ReactNode }) {
  return (
    <At x={FORM.left} y={top - 32}>
      <div style={{ fontFamily: SANS, fontSize: 19, color: '#555', marginBottom: 10 }}>{label}</div>
      <div
        style={{
          width: FORM.fieldW,
          height: FORM.fieldH,
          borderRadius: 12,
          background: 'white',
          border: `1.5px solid ${focused ? ACCENT : '#dedbd4'}`,
          boxShadow: focused ? '0 0 0 4px rgba(56,189,248,0.18)' : 'none',
          display: 'flex',
          alignItems: 'center',
          padding: '0 18px',
          fontFamily: SANS,
          fontSize: 25,
        }}
      >
        {children}
      </div>
    </At>
  )
}

function AgentPointer({ x, y, visible, opacity, ring }: { x: number; y: number; visible: boolean; opacity: number; ring: number }) {
  if (!visible) return null
  return (
    <div style={{ position: 'absolute', left: x, top: y, opacity }}>
      {ring > 0 && ring < 1 && (
        <div style={{ position: 'absolute', left: -32, top: -32, width: 64, height: 64, borderRadius: 99, border: `3px solid ${ACCENT}`, transform: `scale(${round(0.3 + ring)})`, opacity: 1 - ring }} />
      )}
      <svg width="38" height="38" viewBox="0 0 24 24" style={{ filter: 'drop-shadow(0 4px 8px rgba(0,0,0,0.35))' }}>
        <path d="M4 2l16 9.5-7 1.6L9.6 20z" fill={INK} stroke="white" strokeWidth="1.4" strokeLinejoin="round" />
      </svg>
      <div style={{ position: 'absolute', left: 32, top: 30, fontFamily: MONO, fontSize: 16, color: BG, background: ACCENT, padding: '3px 9px', borderRadius: 6, whiteSpace: 'nowrap' }}>agent</div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Scene 2: read a thread, reply, wait for the answer
// ---------------------------------------------------------------------------

const B = { tx: 110, ty: 230, tw: 1060, th: 620, cardX: 1250, cardW: 540, cardH: 140 }
const B_SLOTS = [290, 470, 650]
const B_AT = { card1: 1.2, reply: 3.2, replyLand: 3.95, card3: 5.9 }

const B_STEPS: TermStep[] = [
  { cmd: 'zele mail read 18f0c2a9b4e1', at: 0.3, cps: 34 },
  { out: 'from: Dana <dana@acme.com>\nsubject: Intro call next week?', at: B_AT.card1 },
  { cmd: 'zele mail reply 18f0c2a9b4e1 --body "Tuesday 3pm works."', at: 2.0, cps: 52 },
  { out: '✓ Reply sent to dana@acme.com', at: B_AT.reply, tone: 'ok' },
  { cmd: "zele mail watch --filter 'from:dana@acme.com'", at: 3.9, cps: 56 },
  { spin: 'Watching INBOX every 15s', at: 4.8, until: B_AT.card3, done: 'New email after 2h' },
  { out: 'subject: [[Re: Intro call next week?]]', at: B_AT.card3 + 0.1 },
]

const B_CAM: CamKey[] = [
  { t: 0, x: 640, y: 540, z: 1.2 },
  { t: 1.0, x: 800, y: 540, z: 1.06 },
  { t: 2.6, x: 890, y: 542, z: 1.0 },
  { t: 4.0, x: 990, y: 548, z: 1.0 },
  { t: 5.6, x: 990, y: 556, z: 1.03 },
  { t: 7.2, x: 1000, y: 562, z: 1.05 },
]

export function ReplyFlow() {
  const t = useSeconds()
  const c1 = seg(t, B_AT.card1, 0.7)
  const c3 = seg(t, B_AT.card3, 0.7)
  const replyFrom: Pt = [colX(B.tx, 24), rowY(B.ty, 3)]
  const replyTo: Pt = [B.cardX + 40 + B.cardW / 2, B_SLOTS[1] + B.cardH / 2]
  const replyC: Pt = [1080, 280]
  const rs = seg(t, B_AT.reply, B_AT.replyLand - B_AT.reply, INOUT)
  const card3Glow = 1 - seg(t, B_AT.card3 + 0.2, 1.2)

  return (
    <Shot keys={B_CAM} enter="right" exit="up">
      <Trail d={qd(replyFrom, replyC, replyTo)} progress={rs} fade={seg(t, B_AT.replyLand, 0.5)} dashed />
      <TerminalAt x={B.tx} y={B.ty} steps={B_STEPS} width={B.tw} height={B.th} title="agent — you@gmail.com" />

      {/* thread line */}
      <div style={{ position: 'absolute', left: B.cardX - 34, top: B_SLOTS[0] + 70, width: 2, height: round((B_SLOTS[2] - B_SLOTS[0]) * seg(t, B_AT.card1, 4.8, (x) => x)), background: LINE }} />

      <At x={B.cardX + 160 * (1 - c1)} y={B_SLOTS[0]} style={{ opacity: c1 }}>
        <MailCard initial="D" color="#c084fc" name="Dana" text="Intro call next week?" />
      </At>

      {t >= B_AT.reply && (
        <Float p={quad(replyFrom, replyC, replyTo, rs)} scale={0.45 + 0.55 * rs} opacity={clamp01((t - B_AT.reply) / 0.15)}>
          <MailCard outgoing name="You" text="Tuesday 3pm works." />
        </Float>
      )}

      <At x={B.cardX + 160 * (1 - c3)} y={B_SLOTS[2]} style={{ opacity: c3 }}>
        <MailCard initial="D" color="#c084fc" name="Dana" text="Perfect, see you then." glow={card3Glow} unread />
      </At>
      <Ring p={[B.cardX + 54, B_SLOTS[2] + 52]} t={t} start={B_AT.card3 + 0.15} size={100} />
    </Shot>
  )
}

function MailCard({ initial, color, name, text, outgoing, glow = 0, unread }: { initial?: string; color?: string; name: string; text: string; outgoing?: boolean; glow?: number; unread?: boolean }) {
  return (
    <div
      style={{
        ...PANEL,
        width: B.cardW,
        height: B.cardH,
        padding: '24px 26px',
        display: 'flex',
        gap: 20,
        border: `1px solid ${outgoing || glow > 0 ? 'rgba(56,189,248,0.5)' : LINE}`,
        boxShadow: `${PANEL.boxShadow}, 0 0 ${round(30 + 70 * glow)}px rgba(56,189,248,${round(outgoing ? 0.18 : 0.3 * glow)})`,
      }}
    >
      {outgoing ? (
        <MailTile logo size={56} glow={0.4} />
      ) : (
        <div style={{ width: 56, height: 56, borderRadius: 999, background: color, display: 'grid', placeItems: 'center', fontFamily: SANS, fontSize: 26, fontWeight: 600, color: BG, flexShrink: 0 }}>{initial}</div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: 1 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ fontFamily: SANS, fontSize: 24, color: MUTED }}>{name}</div>
          {unread && <div style={{ width: 10, height: 10, borderRadius: 99, background: ACCENT }} />}
        </div>
        <div style={{ fontFamily: SANS, fontSize: 28, color: FG, whiteSpace: 'nowrap' }}>{text}</div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Scene 3: create a calendar event with an attendee and a Meet link
// ---------------------------------------------------------------------------

const C = { tx: 160, ty: 90, tw: 1600, th: 270 }
const CAL = { x: 160, y: 400, w: 1600, h: 620, head: 64, gutter: 96 }
const COL = (CAL.w - CAL.gutter) / 5
const ROW = (CAL.h - CAL.head) / 9
const C_AT = { fly: 2.0, land: 2.65 }
const DAYS = ['Mon 30', 'Tue 1', 'Wed 2', 'Thu 3', 'Fri 4']
const BUSY = [
  { d: 0, h: 10, len: 1 },
  { d: 0, h: 14, len: 1.5 },
  { d: 1, h: 9.5, len: 1 },
  { d: 2, h: 11, len: 2 },
  { d: 2, h: 16, len: 1 },
  { d: 3, h: 13, len: 1 },
  { d: 4, h: 10, len: 1 },
  { d: 4, h: 15.5, len: 1 },
]

const C_STEPS: TermStep[] = [
  { cmd: "zele cal create --summary 'Intro call' --from 2026-12-01T15:00 --attendees dana@acme.com --meet", at: 0.3, cps: 72 },
  { out: '✓ Event created', at: 1.65, tone: 'ok' },
]

const C_CAM: CamKey[] = [
  { t: 0, x: 960, y: 230, z: 1.14 },
  { t: 1.85, x: 950, y: 252, z: 1.15 },
  { t: 2.65, x: 760, y: 720, z: 1.32 },
  { t: 4.0, x: 735, y: 742, z: 1.37 },
  { t: 5.6, x: 860, y: 700, z: 1.2 },
]

function slot(d: number, h: number, len: number) {
  return { x: CAL.x + CAL.gutter + d * COL + 6, y: CAL.y + CAL.head + (h - 9) * ROW + 3, w: COL - 12, h: len * ROW - 6 }
}

export function CalendarFlow() {
  const t = useSeconds()
  const calIn = seg(t, 0.15, 0.9)
  const ev = slot(1, 15, 1)
  const evTo: Pt = [ev.x + ev.w / 2, ev.y + ev.h / 2]
  const evFrom: Pt = [colX(C.tx, 8), rowY(C.ty, 1)]
  const evC: Pt = [260, 520]
  const fs = seg(t, C_AT.fly, C_AT.land - C_AT.fly, INOUT)
  const live = t >= C_AT.land

  return (
    <Shot keys={C_CAM} enter="down" exit="left">
      <TerminalAt x={C.tx} y={C.ty} steps={C_STEPS} width={C.tw} height={C.th} />

      <At x={CAL.x} y={CAL.y + 60 * (1 - calIn)} style={{ opacity: calIn }}>
        <div style={{ ...PANEL, width: CAL.w, height: CAL.h, overflow: 'hidden', position: 'relative' }}>
          {DAYS.map((d, i) => {
            const active = i === 1 && live
            return (
              <div key={d} style={{ position: 'absolute', left: CAL.gutter + i * COL, top: 0, width: COL, height: CAL.head, display: 'flex', alignItems: 'center', paddingLeft: 18, fontFamily: SANS, fontSize: 24, color: active ? ACCENT : MUTED, borderLeft: `1px solid ${LINE}` }}>
                {d}
              </div>
            )
          })}
          {Array.from({ length: 9 }, (_, i) => (
            <div key={i} style={{ position: 'absolute', left: 0, right: 0, top: CAL.head + i * ROW, height: ROW, borderTop: `1px solid ${LINE}` }}>
              <div style={{ position: 'absolute', left: 22, top: 8, fontFamily: MONO, fontSize: 18, color: MUTED }}>{String(9 + i).padStart(2, '0')}</div>
            </div>
          ))}
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} style={{ position: 'absolute', top: 0, bottom: 0, left: CAL.gutter + i * COL, width: 1, background: LINE }} />
          ))}
          {/* today column glow when the event lands */}
          <div style={{ position: 'absolute', top: 0, bottom: 0, left: CAL.gutter + COL, width: COL, background: 'rgba(56,189,248,0.05)', opacity: seg(t, C_AT.land, 0.6) }} />
        </div>
      </At>

      {BUSY.map((b, i) => {
        const s = slot(b.d, b.h, b.len)
        const p = seg(t, 0.5 + i * 0.06, 0.6)
        return (
          <div key={i} style={{ position: 'absolute', left: s.x, top: s.y + 60 * (1 - calIn), width: s.w, height: s.h, borderRadius: 10, background: 'rgba(255,255,255,0.055)', borderLeft: '4px solid rgba(255,255,255,0.16)', opacity: p * calIn, padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ width: '62%', height: 9, borderRadius: 9, background: 'rgba(255,255,255,0.14)' }} />
            {s.h > 70 && <div style={{ width: '38%', height: 9, borderRadius: 9, background: 'rgba(255,255,255,0.08)' }} />}
          </div>
        )
      })}

      {t >= C_AT.fly && (
        <Float p={quad(evFrom, evC, evTo, fs)} scale={live ? 1 + 0.06 * (1 - pop(t, C_AT.land, 0.5)) : 0.55 + 0.45 * fs} opacity={clamp01((t - C_AT.fly) / 0.15)}>
          <EventBlock w={ev.w} h={ev.h} t={t} />
        </Float>
      )}
      <Ring p={evTo} t={t} start={C_AT.land} size={300} />
    </Shot>
  )
}

function EventBlock({ w, h, t }: { w: number; h: number; t: number }) {
  const dana = pop(t, C_AT.land + 0.25)
  const meet = pop(t, C_AT.land + 0.4)
  return (
    <div
      style={{
        width: w,
        height: h,
        borderRadius: 10,
        background: 'rgba(56,189,248,0.2)',
        borderLeft: `5px solid ${ACCENT}`,
        boxShadow: `0 0 60px rgba(56,189,248,0.35), inset 0 0 0 1px rgba(56,189,248,0.45)`,
        display: 'flex',
        alignItems: 'center',
        padding: '0 12px 0 16px',
        gap: 10,
        backdropFilter: 'blur(6px)',
      }}
    >
      <div style={{ fontFamily: SANS, fontSize: 24, color: FG, whiteSpace: 'nowrap', flex: 1 }}>Intro call</div>
      <div style={{ width: 34, height: 34, borderRadius: 999, background: '#c084fc', display: 'grid', placeItems: 'center', fontFamily: SANS, fontSize: 17, fontWeight: 600, color: BG, transform: `scale(${round(dana)})` }}>D</div>
      <div style={{ width: 34, height: 34, borderRadius: 9, background: 'rgba(255,255,255,0.1)', display: 'grid', placeItems: 'center', transform: `scale(${round(meet)})` }}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill={ACCENT}>
          <rect x="2" y="6" width="13" height="12" rx="2.5" />
          <path d="M16.5 10.5 22 7v10l-5.5-3.5z" />
        </svg>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Scene 4: zele mcp, every command is a tool for Claude Code, Cursor and Codex
// ---------------------------------------------------------------------------

// Simple Icons paths (24x24).
const ICONS = {
  claude:
    'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z',
  cursor:
    'M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23',
  openai:
    'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z',
}

const CLIENTS = [
  { name: 'Claude Code', icon: ICONS.claude, color: '#d97757', y: 520 },
  { name: 'Cursor', icon: ICONS.cursor, color: FG, y: 680 },
  { name: 'Codex', icon: ICONS.openai, color: FG, y: 840 },
]
const TOOLS = ['mail_list', 'mail_read', 'mail_reply', 'mail_watch', 'cal_events', 'cal_create'].map((name, i) => ({ name, y: 430 + i * 100 }))
const HUB: Pt = [960, 680]
const CLIENT_X = 360
const TOOL_X = 1560
const D_CALLS = [
  { client: 0, tool: 3, at: 2.9 },
  { client: 1, tool: 4, at: 4.1 },
]
// Each call: request to hub, hub to tool, tool works, answer back the same way.
const HOP = 0.45

const D_STEPS: TermStep[] = [{ cmd: 'claude mcp add zele -- npx -y zele mcp', at: 0.3, cps: 34 }]

const D_CAM: CamKey[] = [
  { t: 0, x: 960, y: 220, z: 1.35 },
  { t: 1.2, x: 960, y: 262, z: 1.3 },
  { t: 2.0, x: 960, y: 560, z: 1.0 },
  { t: 3.5, x: 905, y: 600, z: 1.04 },
  { t: 5.0, x: 1020, y: 620, z: 1.07 },
  { t: 6.6, x: 1000, y: 612, z: 1.11 },
]

function clientEdge(i: number): [Pt, Pt, Pt, Pt] {
  const y = CLIENTS[i].y
  return [[CLIENT_X + 150, y], [CLIENT_X + 280, y], [HUB[0] - 280, HUB[1]], [HUB[0] - 160, HUB[1]]]
}

function toolEdge(j: number): [Pt, Pt, Pt, Pt] {
  const y = TOOLS[j].y
  return [[HUB[0] + 160, HUB[1]], [HUB[0] + 280, HUB[1]], [TOOL_X - 280, y], [TOOL_X - 140, y]]
}

function reversed(e: [Pt, Pt, Pt, Pt]): [Pt, Pt, Pt, Pt] {
  return [e[3], e[2], e[1], e[0]]
}

export function McpFlow() {
  const t = useSeconds()

  const packets: ReactNode[] = []
  const activeTools = new Set<number>()
  const activeClients = new Set<number>()
  D_CALLS.forEach((call, k) => {
    const ce = clientEdge(call.client)
    const te = toolEdge(call.tool)
    const back = call.at + 2 * HOP + 0.15
    const hops: { e: [Pt, Pt, Pt, Pt]; at: number; answer: boolean }[] = [
      { e: ce, at: call.at, answer: false },
      { e: te, at: call.at + HOP, answer: false },
      { e: reversed(te), at: back, answer: true },
      { e: reversed(ce), at: back + HOP, answer: true },
    ]
    hops.forEach((h, i) => {
      const s = clamp01((t - h.at) / HOP)
      if (s <= 0 || s >= 1) return
      const p = cubic(...h.e, INOUT(s))
      packets.push(
        <Float key={`${k}-${i}`} p={p}>
          {h.answer ? (
            <div style={{ fontFamily: MONO, fontSize: 18, color: BG, background: GREEN, padding: '4px 10px', borderRadius: 8, boxShadow: '0 0 30px rgba(134,239,172,0.6)' }}>yaml</div>
          ) : (
            <div style={{ width: 18, height: 18, borderRadius: 99, background: ACCENT, boxShadow: '0 0 24px rgba(56,189,248,0.9)' }} />
          )}
        </Float>,
      )
    })
    if (t >= call.at + 2 * HOP - 0.05 && t < back + 0.6) activeTools.add(call.tool)
    if (t >= call.at && t < back + 2 * HOP + 0.5) activeClients.add(call.client)
  })

  const edgeDraw = (start: number) => seg(t, start, 0.8)

  return (
    <Shot keys={D_CAM} enter="right" exit="down">
      <svg width={1920} height={1080} style={{ position: 'absolute', left: 0, top: 0, overflow: 'visible' }}>
        {CLIENTS.map((c, i) => {
          const on = activeClients.has(i)
          return <path key={c.name} d={cd(...clientEdge(i))} pathLength={1} stroke={on ? ACCENT : 'rgba(255,255,255,0.22)'} strokeWidth={on ? 3 : 2} fill="none" strokeDasharray="1 1" strokeDashoffset={round(1 - edgeDraw(1.5 + i * 0.1))} />
        })}
        {TOOLS.map((tool, j) => {
          const on = activeTools.has(j)
          return <path key={tool.name} d={cd(...toolEdge(j))} pathLength={1} stroke={on ? ACCENT : 'rgba(255,255,255,0.22)'} strokeWidth={on ? 3 : 2} fill="none" strokeDasharray="1 1" strokeDashoffset={round(1 - edgeDraw(1.9 + j * 0.07))} />
        })}
      </svg>

      <TerminalAt x={460} y={110} steps={D_STEPS} width={1000} height={180} title="you — zsh" />

      {CLIENTS.map((c, i) => {
        const p = pop(t, 1.3 + i * 0.1, 0.5)
        const on = activeClients.has(i)
        return (
          <Float key={c.name} p={[CLIENT_X, c.y]} scale={0.7 + 0.3 * p} opacity={clamp01(p)}>
            <div style={{ ...PANEL, width: 300, height: 92, display: 'flex', alignItems: 'center', gap: 18, padding: '0 24px', border: `1px solid ${on ? 'rgba(56,189,248,0.5)' : LINE}`, boxShadow: on ? `${PANEL.boxShadow}, 0 0 60px ${ACCENT_SOFT}` : PANEL.boxShadow }}>
              <svg width={40} height={40} viewBox="0 0 24 24" fill={c.color}>
                <path d={c.icon} />
              </svg>
              <div style={{ fontFamily: SANS, fontSize: 28, color: FG, whiteSpace: 'nowrap' }}>{c.name}</div>
            </div>
          </Float>
        )
      })}

      <Float p={HUB} scale={0.7 + 0.3 * pop(t, 1.5, 0.55)} opacity={clamp01(pop(t, 1.5, 0.55))}>
        <div style={{ ...PANEL, width: 320, height: 112, display: 'flex', alignItems: 'center', gap: 20, padding: '0 26px', border: '1px solid rgba(56,189,248,0.5)', boxShadow: `${PANEL.boxShadow}, 0 0 90px ${ACCENT_SOFT}` }}>
          <MailTile logo size={60} glow={0.7} />
          <div style={{ fontFamily: MONO, fontSize: 32, color: FG, whiteSpace: 'nowrap' }}>zele mcp</div>
        </div>
      </Float>

      {TOOLS.map((tool, j) => {
        const p = pop(t, 1.9 + j * 0.07, 0.45)
        const on = activeTools.has(j)
        return (
          <Float key={tool.name} p={[TOOL_X, tool.y]} scale={(0.7 + 0.3 * p) * (on ? 1.06 : 1)} opacity={clamp01(p)}>
            <div style={{ ...PANEL, borderRadius: 14, width: 280, height: 64, display: 'flex', alignItems: 'center', padding: '0 22px', gap: 14, border: `1px solid ${on ? 'rgba(56,189,248,0.6)' : LINE}`, boxShadow: on ? `${PANEL.boxShadow}, 0 0 50px rgba(56,189,248,0.3)` : PANEL.boxShadow }}>
              <div style={{ width: 10, height: 10, borderRadius: 99, background: on ? ACCENT : 'rgba(255,255,255,0.25)' }} />
              <div style={{ fontFamily: MONO, fontSize: 26, color: on ? ACCENT : FG }}>{tool.name}</div>
            </div>
          </Float>
        )
      })}

      {packets}
    </Shot>
  )
}

// ---------------------------------------------------------------------------
// End card: the mark and the install command, nothing else
// ---------------------------------------------------------------------------

const E_CAM: CamKey[] = [
  { t: 0, x: 960, y: 560, z: 1.0 },
  { t: 3.4, x: 960, y: 548, z: 1.08 },
]

export function EndCard() {
  const t = useSeconds()
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  const mark = dspring(frame, fps, 0.8, 0.2)
  const cmd = 'npm i -g zele'
  const typed = cmd.slice(0, Math.max(0, Math.floor((t - 0.8) * 22)))
  const box = seg(t, 0.5, 0.7)
  return (
    <Shot keys={E_CAM} enter="up">
      <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 50 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 30, transform: `scale(${round(0.85 + 0.15 * mark)})` }}>
          <ZeleMark size={170} progress={clamp01(t / 1.1)} />
          <div style={{ fontFamily: SERIF, fontSize: 210, color: FG, letterSpacing: '-0.04em', lineHeight: 1 }}>zele</div>
        </div>
        <div style={{ fontFamily: MONO, fontSize: 40, color: FG, padding: '20px 36px', borderRadius: 16, border: `1px solid ${LINE}`, background: 'rgba(16,18,22,0.9)', minWidth: 480, opacity: box, transform: `translateY(${round((1 - box) * 24)}px)` }}>
          <span style={{ color: ACCENT }}>❯ </span>
          <CommandText text={typed} />
          <Cursor frame={frame} />
        </div>
      </div>
    </Shot>
  )
}
