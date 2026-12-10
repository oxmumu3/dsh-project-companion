# DSH Dot Desktop Design Contract (`DESIGN.md`)

> Single source of truth for `@oxmumu3/dsh-project-companion` (`client/muse/*`, `client/app.jsx`), aligned with the DSH Dot cross-platform `DSH/dot-spec/DESIGN.md` & `DOT-DESIGN-AND-BRAND-SYSTEM.md`.

## 1. Visual Identity & Mode
- **Surface Mode**: `Operate` (Xuan-paper editorial workbench inside DSH host — inherit `--dsw-alias-*` tokens for automatic Light/Dark parity).
- **Color Budget**: `< 3%` chromatic ink; wisteria conic shimmer (`--dot-flow`) reserved **only** for active AI thinking/proactive items.

## 2. Locked Tokens (`No Raw Hex Outside Token Files`)
- **Token Sources**: `client/dsh-ui/tokens.css` (bridged `--dui-*` + `--dot-qr-surface` / `--dot-qr-ink`), `client/app.jsx` (root `--dot-*` -> `--dsw-alias-*` mapping), `client/muse/muse.css` (`--dot-flow-*` stops & component variables).
- **Core Variables**: `--dot-paper`, `--dot-card`, `--dot-surface-soft`, `--dot-ink`, `--dot-ink-2`, `--dot-muted`, `--dot-line`, `--dot-line-strong`, `--dot-hover`, `--dot-tint`, `--dot-blue`, `--dot-success`, `--dot-warn`, `--dot-error`, `--dot-proactive`, `--dot-proactive-ring`, `--dot-session-{wait,run,done,quiet}`.
- **Contrast Rule**: Light/Dark parity handled exclusively via `--dsw-alias-*` CSS tokens; do not hardcode raw hex in JSX/CSS outside `tokenFiles`.

## 3. Typography & CJK Floor
- **Font Stack**: `var(--dot-editorial-serif)` (`DotEditorialSerif-Regular`, weight `400`, `font-synthesis: none`) for brand wordmark, greeting, and session/focus card titles; system sans (`-apple-system`, `PingFang SC`) with `font-variant-numeric: tabular-nums` for status, digits, and action controls.
- **CJK Floor**: Global `line-height: 1.65`; never apply `text-transform: uppercase` to CJK strings or use `.monospaced` / `font-mono` outside code blocks.

## 4. Existing Component Inventory (`Reuse First — Do Not Reinvent`)
| Surface / Role | Existing Component (`Symbol`) | Source File | Allowed Extension |
| :--- | :--- | :--- | :--- |
| **Host Token Bridge & Dialog** | `--dui-*` tokens, `DshDialog` (`createDshDialog`) | `client/dsh-ui/tokens.css`, `client/dsh-ui/Dialog.jsx` | Adopted from `oxmumu3/dsh-ui` (replaces private host `Modal`) |
| **Topbar & Nav Tabs** | `MuseTopbar` (`.muse-topbar`) | `client/muse/muse-views.jsx` | Existing nav slots only |
| **Today 3D Carousel** | `MuseFocusCarousel` (`.muse-carousel*`) | `client/muse/muse-views.jsx` | Card data binding only |
| **Micro Cards & Modal** | `MuseMicroCardFace`, `MuseMicroCardDialog` | `client/muse/muse-views.jsx` | Declarative 4-primitive blocks |
| **Today / Sessions / Threads** | `MuseTodayView`, `MuseSessionsView`, `MuseThreadsView` | `client/muse/muse-views.jsx` | Extend existing rows/sections |
| **Onboarding / Brief / QR** | `MuseDayZeroWorkspaceCard`, `MuseBriefDialog`, `MuseMobilePairDialog` | `client/muse/muse-views.jsx` | Reuse native `<dialog>` |
| **Colophon Footer** | `MuseColophonFooter` (`.muse-colophon*`) | `client/muse/muse-views.jsx` | Static repo/release links |

## 5. Do / Don't & Guardrails
- **Do**: Keep `backdrop-filter: none` on flex topbar; keep `.muse-session-dot` true to the 3-axis dot grammar; preserve OAuth modules untouched.
- **Don't**: Never put infinite CSS shimmer on `.muse-mobile-hero` or idle promo cards (`S3`); never leak `电脑同源 / 电脑原有 / 落盘 / Fail-Closed` in UI copy (`S2`).

```json design-guard
{
  "version": 1,
  "project": "dsh-dot-desktop",
  "tokenFiles": ["client/dsh-ui/tokens.css", "client/app.jsx", "client/muse/muse.css"],
  "forbidRawHex": {
    "enabled": true,
    "severity": "Medium",
    "excludeFiles": ["index.js", "src/google-*.js", "docs/**", "bridge-maintenance/**"],
    "allowPatterns": ["transparent", "currentColor"]
  },
  "forbidPatterns": [
    {
      "id": "DD-GUARD-01",
      "smell": "S4",
      "severity": "High",
      "pattern": "font-mono|font-family:\\s*[^;]*(?:SF Mono|JetBrains Mono|ui-monospace)",
      "flags": "i",
      "message": "Do not introduce monospace font stacks on Dot desktop editorial views",
      "excludeFiles": ["src/client-conversation.js"]
    },
    {
      "id": "DD-GUARD-02",
      "smell": "S2",
      "severity": "High",
      "pattern": "电脑同源|电脑原有|主会话新建|Fail-Closed",
      "flags": "g",
      "message": "Internal dev/architecture terminology must not appear in Dot desktop UI"
    }
  ]
}
```
