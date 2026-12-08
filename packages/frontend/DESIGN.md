# DESIGN.md — Tailnet Console UI

Dark instrument-panel ops console. Precise, dense, scan-first. Operate mode: clarity and consistency over expression.

## Tokens (`src/styles.css` `:root` — the only place values live)

| Group | Tokens |
| --- | --- |
| Surfaces | `--bg` #0d1117 · `--surface` #161b22 · `--surface-alt` #1f2630 · `--surface-hover` #242c38 |
| Borders | `--border` #272e37 · `--border-strong` #444c56 |
| Text | `--text` #e6edf3 · `--muted` #919aa4 |
| Signals | `--accent` #388bfd · `--accent-emphasis` #1f6feb · `--accent-fg` #79c0ff · `--accent-subtle` · `--ring` · `--danger`/`--danger-fg`/`--danger-subtle` · `--ok` #3fb950 · `--ok-subtle` · `--warn` #d29922 · `--warn-subtle` |
| Type | `--font-sans` (system) · `--mono` · `--fs-xs` 11 → `--fs-lg` 16px |
| Space | `--space-1` 4 → `--space-6` 32px |
| Radii | `--radius-sm` 4 · `-md` 6 · `-lg` 8 · `-xl` 12 · `-full` |
| Elevation | `--shadow-sm` · `--shadow-lg` |
| Motion | `--dur-fast` 120ms · `--dur-med` 200ms · `--ease-out` cubic-bezier(0.16,1,0.3,1) |
| Layout | `--sidebar-width` 300px |

## Structure

- `src/styles.css` — global system: tokens, topbar, sidebar/device cards, tabs, buttons, inputs, modals, banner, browser-surface theming (scrollbars, selection, focus rings). Sole global stylesheet.
- `src/styles/terminal.css`, `files.css`, `intake.css` — per-view, scoped under `#panel-terminal` / `#panel-files` / `.enroll-panel` + `.intake-*`, `.files-*`, `.term-*` classes. Additive only; never redefine global classes.
- `src/styles/approvals.css`, `devices.css`, `exec.css` — per-view styles for the Approvals, Devices, and Quick Run panels (`.approvals-*`, `.devices-*` / `.mobile-device-*`, `.exec-*` classes). Additive only; never redefine global classes.
- `src/styles/mobile-shell.css` — mobile-first shell: `.toast-*` notifications and the `≤720px` bottom navigation (`.mobile-bottom-nav`, `.mobile-nav-btn`, `.mobile-nav-badge`), compact topbar, and full-bleed modals. Additive only; never redefine global classes.

## Rules

- Every color, size, and duration comes from a token; no one-off hex values.
- States are mandatory everywhere: hover, active, focus-visible, disabled, loading, error, empty.
- Icons: small inline SVGs, one consistent 1.4–1.5px stroke. Never emoji.
- Device metadata is quiet mono text (host line, ops line) — never chips. Chips are for status/identity inside modals only.
- Motion: one authored moment per surface (status pulse, modal rise); all of it dies under `prefers-reduced-motion`.
- Contrast: body/muted text ≥ 4.5:1 on their surfaces; terminal ANSI palette ≥ 8:1 on black.
- Responsive: ≤ 720px the sidebar becomes an overlay drawer; coarse pointers get 28px touch targets.
- No glassmorphism, no gradient text, no decorative shadows, no card-in-card nesting.

