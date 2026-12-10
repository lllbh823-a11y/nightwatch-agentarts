# NightWatch 守夜人 · War Room design specification

NightWatch · Huawei ICT Innovation Competition 11 · React, TypeScript and SVG

## 1. Visual direction — Swiss Precision Instrument

NightWatch uses a calm, architectural **Swiss Precision Instrument** design system built for operational clarity under stress. The event sequence remains **告警 → 根因 → 确定性证据 → 人工批准 → 健康验收 → 复盘回流**.

- **Daylight (default)** pairs warm mineral paper (`#F6F5F1`) with pure matte white reading instruments (`#FFFFFF`), 1 px hairline borders (`#E2E0D8`), and razor-sharp obsidian ink (`#111113`).
- **Aerospace (dark)** pairs matte carbon graphite (`#0B0C0E`) with deep charcoal instruments (`#141518`) and crisp ivory ink (`#F4F4F1`).
- **No decorative glass or AI noise**: no aurora background washes, no `backdrop-filter` blur soup, no pointer-following radial spotlight, no SVG turbulence filters, and no full-pill soup. Elevation is declared once via crisp 1 px borders on cards and restrained shadows exclusively on overlays/dialogs.
- **Ink contrast ladder (zero pale gray micro-copy)**: every HTML text node stays at or above `12.5px` (`0.78125rem`) with WCAG AAA contrast — even metadata (`--ink-meta`: `#4E4E55` on light, `#9E9FA8` on dark) exceeds `7.2:1`. Hierarchy comes from scale, weight, and spacing rhythm rather than shrinking labels to 10 px light gray.
- **Restrained color**: solid ink primary CTAs (`#141416` light / `#F4F4F1` dark) paired with Precision Cobalt (`#1D4ED8` / `#60A5FA`) exclusively for focus, active selections, links, and telemetry waveforms. Semantic emerald, amber, and crimson appear only when actual incident state demands attention, always accompanied by text labels or distinct line patterns.

## 2. Spatial architecture & progressive disclosure

### Single-row command bar

- One sticky 56 px header (`border-bottom: 1px solid var(--line)`, solid surface) replaces the former stacked masthead and ribbon, keeping persistent chrome well under 12% of viewport height.
- **Left**: brand identity (`守夜人 NightWatch`) + single subtle live condition indicator.
- **Center**: compact **Scenario Picker** disclosure (`S1`–`S6`, showing the staged scenario code and title, with full list + `仅注入` action inside) paired with **one primary CTA** (`注入并排障` when idle, `启动自治排障` when alerts are firing, `停止流` while analysis runs).
- **Right**: `知识库`, `⌘K` command palette trigger (`#command-trigger`), theme toggle, and `更多` disclosure menu containing orchestration mode (`demo / agentarts / mock`), evaluation center, guided tour switch, digit-shortcut switch, and reset.
- Global keyboard shortcuts (`1`–`6` to stage scenarios, `⌘K` / `Ctrl+K` for palette, `Escape` to close topmost disclosure/dialog) remain fully preserved with IME and editable-field guards.

### Main command stage & right intelligence rail

- Centered container (`max-width: 1520px`, `28px` desktop gutter) split into a primary command stage (`minmax(0, 1.85fr)`) and a sticky intelligence rail (`minmax(340px, 410px)`) with a generous `24px` column gap and `20px` vertical stage rhythm.
- **Incident hero header**: bold `30px` `h1`, single-line readable summary (`14.5px` `--ink-secondary`), root/surface code markers, bold `28px` tabular MTTR readout on the right, and a quiet inline `告警 N · 审计 N` trigger when idle.
- **Conditional Alert & Security Banner**: hidden when `firing.length === 0 && audits.length === 0` so idle state stays spotless; appears immediately as a high-contrast framed banner whenever an alert fires or a safety rule blocks execution.
- **Contextual Focus Decision Gate**: compact and quiet when idle; expands with a crisp semantic full border, subtle tinted surface, deterministic calculation summary, and clear primary/secondary action hierarchy during `pending`, `blocked`, and `recovered` states.
- **Causal Topology**: generous `18–22px` inset, `224px` clean matte graph well (`--well`, no blue dot grid), crisp `50px` white/graphite service tiles with `13.5px` service names and `12px` tabular metrics, distinct root-lock corners and symptom protection tags.
- **Live Telemetry**: `184px` breathing waveform plot, `30px` bold live readout, clean service/metric controls, arrow-key inspection, and high-contrast `12px` axis ticks.
- **Streamlined Right Rail**:
  - Single-source `AgentArts 1 + 4` heading + `EngineBadge` (never duplicated in masthead or left stage).
  - Compact 4-step horizontal pipeline (`分诊 → 根因 → 自愈 → 复盘`, `13.5px` ink labels) replacing the cramped Commander + 4 miniature 10 px tiles; every step opens `AgentArtsModal` focused on that stage.
  - Underline tab filter (`关键证据` / `全部事件`) + replay selector + **Swiss vertical spine timeline** (`1px` structural hairline + `8px` status dot, max 1 key semantic tag per row, crisp `14px` body and `12.5px` timestamps, lazy collapsed `原始 JSON`).

## 3. Typography & motion

- **Font stack**: self-hosted `IBM Plex Sans` (Latin/numerals) + `Noto Sans SC Variable` (full offline CJK) + `JetBrains Mono Variable` (code, IDs, UTC times, metrics).
- **Five-step HTML ramp**: `--text-hero` (`30px`), `--text-section` (`17px`), `--text-body` (`14.5px`), `--text-ui` (`13.5px`), `--text-meta` (`13px`), `--text-compact` (`12.5px` strict HTML floor).
- **Operate-mode motion**: instant first paint (no staggered landing-page boot choreography), crisp `160–240ms` transitions, GSAP Flip for segment thumbs and gate reflows, telemetry stroke draw, numeric interpolation, and topology packet bursts, all honoring `prefers-reduced-motion`.

## 4. Compatibility contract

All existing hook bindings, wire types, transport APIs, SSE stream reconciliation, offline mock engine, local postmortem flywheel, keyboard guards, DOM fallback focus IDs (`#command-trigger`, `#gate-title`), and unit tests (`npm run typecheck`, `npm test`, `npm run build`) remain preserved without breaking changes.
