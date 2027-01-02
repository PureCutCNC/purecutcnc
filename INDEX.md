# INDEX — PureCutCNC

Map of the repo. Start here when picking up new work. Each entry is a one-line summary of what lives in a folder/file, plus a pointer to a deeper `INDEX.md` when one exists.

## Read first
- [PROJECT.md](PROJECT.md) — product purpose, users, scope, safety, terminology, and documentation authority
- [AGENTS.md](AGENTS.md) — assigned-task workflow, execution modes, task routing, coding rules, and verification
- [ARCHITECTURE.md](ARCHITECTURE.md) — current technical architecture, data model, and cross-cutting invariants
- [planning/](planning/INDEX.md) — current durable area-specific design references. **Open `planning/INDEX.md` first**, not the folder listing. Task plans live in GitHub issues; historical plans live in `planning/archive/`.
- [RELEASE.md](RELEASE.md) — release runbook: integration merge, desktop RCs, draft and publish, stable builds, then the manual

## Top-level
- [DRAWING_MODES_TUTORIAL_VOICEOVER.md](DRAWING_MODES_TUTORIAL_VOICEOVER.md) — editable narration source for the Drawing Modes tutorial video
- [src/](src/INDEX.md) — application source (React + TS). **See its INDEX for the breakdown.**
- [src-tauri/](src-tauri/) — Tauri (Rust) wrapper for desktop builds
- [e2e/](e2e/README.md) — Playwright browser coverage, including the split CAM operation and surface-finish specs, and CI lane membership
- [scripts/](scripts/INDEX.md) — quality gates, build/codegen tools, optional agent-dispatch harness, and one-off diagnostics
- [tools/resume-work/](tools/resume-work/INDEX.md) — transcript-backed `/resume-work` handoff reader for agents taking over a worktree
- [tools/manual-impact/](tools/manual-impact/INDEX.md) — parser for the PR description's Manual impact section; the `manual-impact` workflow checks it on every PR and turns it into a user-manual issue on merge (#818)
- [tools/download-manifest-gate/](tools/download-manifest-gate/INDEX.md) — version gate the desktop deploy workflows run before they replace the public download manifest, so a tester build from a feature branch leaves the downloads page and update channel alone (#1000); `deploy.yml` runs it before replacing the public web app (#1013)
- [public/](public/) — static assets served as-is (including generated `icons.svg` and the Add operation card examples under `operation-examples/`).
- [.github/](.github/) — workflows and PR templates
- [.agents/skills/](.agents/skills/) — reusable agent skills: `github-issues` (issue/board/Priority wiring), `manager-delegate` (delegated slices), `frontend-design`, `resume-work`, `brainstorm`, `manual-impact` (the PR description's Manual impact section), `photo-to-relief` (photo to a 16-bit depth map for Import geometry, or a relief STL, with local models)

## Config / metadata
- `package.json` — npm scripts and deps
- `vite.config.ts` — Vite build config
- `tsconfig.*.json` — TS configs (app, node, debug)
- `eslint.config.js` — ESLint rules
- `index.html` — Vite entry HTML
- `CLAUDE.md` / `GEMINI.md` / `.cursorrules` / `.clinerules` / etc. — normalized agent entrypoints that defer to the authority chain above

## How to use this index
1. Start at this file to find the right folder.
2. Open that folder's `INDEX.md` for file-level detail (if one exists).
3. Only then open source files.

## Maintenance
When you add, rename, remove, or significantly change the purpose of a file, update the nearest `INDEX.md` in the same commit. If you create a new folder with non-trivial content, add an `INDEX.md` there and link it from the parent index.
