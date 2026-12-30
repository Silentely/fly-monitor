# Fly Monitor Design System (`DESIGN.md`)

## 1. Visual Identity & Aesthetic Direction

**Precision Infrastructure Console** — calm, high-signal operational clarity inspired by modern cloud infrastructure control planes (Fly.io, Linear, Vercel, Cloudflare), with zero decorative clutter.

- **Signal over Decoration**: Crisp 1px hairline borders, subtle surface elevation steps, tabular-nums monospace metrics, and purposeful status color coding.
- **Anti-Patterns Avoided**: No neon glow gradients, no oversized rounded hero cards, no fake disabled buttons without explanations, no heavy chart library bloat.

## 2. Design Tokens

### Color System

| Token | Dark Theme (Default) | Light Theme | Usage |
|---|---|---|---|
| `--bg-canvas` | `#090B10` | `#F6F7FA` | Application backdrop |
| `--bg-surface` | `#11141C` | `#FFFFFF` | Cards, panels, sidebar |
| `--bg-elevated` | `#171B26` | `#F1F3F8` | Inputs, table headers, hover states |
| `--border-subtle` | `#232838` | `#E3E6EE` | 1px hairlines & dividers |
| `--border-strong` | `#32394F` | `#CBD1DF` | Focused inputs & active buttons |
| `--text-primary` | `#F2F4F8` | `#111625` | Primary headings & values |
| `--text-secondary` | `#9CA4B8` | `#525C73` | Labels, descriptions |
| `--text-muted` | `#697288` | `#7D869C` | Timestamps, secondary metadata |
| `--accent` | `#7C5CFF` | `#6644EE` | Primary brand actions & active nav |
| `--accent-soft` | `rgba(124,92,255,0.14)` | `rgba(102,68,238,0.10)` | Active pill backgrounds |
| `--status-ok` | `#10B981` | `#059669` | Running / Healthy / Official |
| `--status-warn` | `#F59E0B` | `#D97706` | Suspended / Stale / Warning / Forecast |
| `--status-err` | `#F43F5E` | `#E11D48` | Failed / Critical / Unauthorized |
| `--status-info` | `#38BDF8` | `#0284C7` | Deploying / Syncing / Info |

### Typography

- **UI Sans**: `Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif`
- **Metrics & Code Mono**: `"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace`
- **Tabular Numerals**: `font-variant-numeric: tabular-nums` enforced on all KPIs, billing amounts, latency, memory, and timestamps.

### Spacing & Radius

- Base spacing grid: `4px` (`4, 8, 12, 16, 20, 24, 32`).
- Border radius: `6px` for inputs/buttons, `8px` for cards/panels, `9999px` for status dots/badges.

## 3. Information Architecture

Compact 2-group left rail navigation (collapsible on mobile `< 900px`):
- **Infrastructure**: Overview, Accounts, Applications, Billing, Monitoring
- **Operations**: Jobs & Automation, Proxies, API Explorer, Diagnostics & Settings

## 4. Runtime-Aware & Trust Patterns

- Every page adapts to `/api/v1/system/capabilities` (`Cloudflare Native` vs `Docker Standalone`).
- `Docker Only` capabilities display an explicit badge and explanation when running on Cloudflare Workers.
- Billing displays explicit data-confidence badges (`Official`, `Forecast`, `Cached`, `Unavailable`) and never shows `$0.00` when official billing is unavailable.
- All destructive or state-changing actions require explicit user confirmation and produce audit log entries.

## 5. Accessibility & Performance

- Minimum 4.5:1 contrast ratio in both Light and Dark themes.
- Full keyboard navigation and visible focus rings (`2px solid var(--accent)`).
- Zero heavy chart dependencies: custom lightweight SVG area/sparkline charts.
- Bounded log buffer rendering and automatic cleanup on unmount.

## 6. Motion & Easing System

All motion uses a single source of truth defined in `web/src/lib/motion.ts` (`bezier-easing`) and mirrored as CSS custom properties in `web/src/styles/theme.css`.

### Easing Curves & Springs

| Token | Curve / Physics | Primary Usage |
|---|---|---|
| `--ease-out-expo` | `cubic-bezier(0.16, 1, 0.3, 1)` | Modal/Drawer/CommandPalette enter, progress fill, MiniChart SVG draw |
| `--ease-out-quart` | `cubic-bezier(0.22, 1, 0.36, 1)` | Dropdown/Toast enter, dnd-kit card reflow, NumberFlow transform, RevealText, route transition |
| `--ease-in-out-cubic` | `cubic-bezier(0.65, 0, 0.35, 1)` | Reversible transitions and subtle progress shimmer |
| `--ease-snappy` | `cubic-bezier(0.2, 0.8, 0.2, 1)` | Buttons, CopyButton icon swap, hover border/background states |
| `--ease-exit-fast` | `cubic-bezier(0.4, 0, 1, 1)` | Fast exits for all overlays (100–160ms, always shorter than enter) |
| `SPRING_INDICATOR` | `stiffness: 460, damping: 34, mass: 0.8` | Shared `layoutId` pills & tab underlines |
| `SPRING_SWITCH` | `stiffness: 420, damping: 30, mass: 0.75` | SpringSwitch pressed stretch & glide |
| `SPRING_PRESS` | `stiffness: 550, damping: 30, restSpeed: 10` | StatefulButton & CopyButton press recoil (`scale: 0.97`) |
| `SPRING_LAYOUT` | `stiffness: 380, damping: 32, mass: 0.85` | Toast queue reflow |

### Restraint & Liquid Glass Scope

- **Surfaces vs. Chrome**: Data tables, KPI cards, and forms remain opaque for maximum scan speed and contrast (`>= 4.5:1`). Translucent frosted glass (`.glass-chrome`, `.glass-overlay`, `.glass-auth-card`) with subtle 1px specular top highlights is reserved strictly for sticky top chrome, Command Palette, Toasts, and the Auth card.
- **Ambient Backdrop**: Low-speed animated dot grid (`AmbientGridBackground`) appears strictly on the Auth screen and pauses automatically under `prefers-reduced-motion`.
- **Direct Manipulation**: Overview KPI cards support drag-to-reorder via `@dnd-kit/sortable` with `localStorage` persistence and an explicit reset control when reordered.
- **Reduced Motion**: Global `<MotionConfig reducedMotion="user">`, `useReducedMotion()` guards in `CircularProgressRing`, `AnimatedProgressBar`, and `OverviewPage` (`DragOverlay` / `useSortable`), NumberFlow `respectMotionPreference`, `prefersReducedMotion()` guards in `MiniChart` and `RevealText`, and CSS `@media (prefers-reduced-motion: reduce)` ensure instant settlement when requested. Subtle non-spatial opacity crossfades may complete quickly.
- **Unavailable Financial Metrics**: `UsdNumber` and `MetricNumber` render `—` for `null`/`undefined`/non-finite values, never `$0.00`.
