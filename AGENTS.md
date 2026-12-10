# AGENTS.md — PureCutCNC

## Critical Path (read this first)

- **Issue first.** Open a GitHub issue (#NN) before any code. Fast lane skips Plan/Approve **only** if `npm run check:fast-lane` is green.
- **Branch, never `main`.** Work on a feature branch; the `main-requires-pr` ruleset blocks merge without a PR.
- **Build green.** `npm run build` (lint + tsc + tests + icons) must pass before committing.
- **Worktrees only.** Never edit the primary checkout's working tree — use `git worktree add` outside the repo.
- **Protected paths → full lane.** `AGENTS.md`, `src/engine/toolpaths/**`, `src/engine/gcode/**`, `src/machine/**`, `.camj` format, `store/types.ts`, gates, agent entrypoints — plan + approve required.
- **Close with a PR.** End with a PR containing `Closes #NN`; rebase onto `main` first.
- **Replies are short by default.** Under 200 words, no headers or tables — for an answer, a review or a status readout as much as for finished work. Offer the detail in one line instead of appending it.

*See below for full detail — these rules are enforced by CI, hooks, and the GitHub ruleset; skipping one because it felt optional is how drift starts.*

## What This Is

PureCutCNC is a browser-based 2.5D CAD/CAM application for CNC hobbyists. It collapses CAD sketching and CAM operation definition into a single workflow. Built with Vite + React + TypeScript, state managed by Zustand, with a Tauri wrapper for desktop builds. Read [`PROJECT.md`](PROJECT.md) for the product contract and safety boundaries.

## Code Map (read first)

Start every session by reading [`INDEX.md`](INDEX.md) at the repo root. It maps the codebase folder-by-folder and points to per-folder `INDEX.md` files for deeper detail. When you work inside a folder that has an `INDEX.md`, read it before exploring files there. Prefer the index over grepping blind.

**Maintenance rule:** when you add, rename, remove, or significantly change the purpose of a file, update the nearest `INDEX.md` in the same commit. If you create a new folder with non-trivial content, add an `INDEX.md` there and link it from the parent index.

## Codebase memory (MCP)

If the `codebase-memory-mcp` server is connected, prefer its graph tools (`search_graph`, `get_architecture`, `trace_path`, `get_code_snippet`, `search_code`) over blind grep for structural questions; fall back to Grep/Glob/Read for text content.

**Every tool takes a `project` argument that is the project *name*, not a filesystem path.** Call `list_projects` first and pass back the exact `name` it returns (the repo path with `/` replaced by `-`, e.g. `Users-frankp-Projects-purecutcnc`). Passing a path yields `{"error":"project not found or not indexed"}` — a wrong-argument error, not a broken server; retry with the name. If the repo isn't listed yet, run `index_repository` once. If calls repeatedly fail with `Connection closed`, the local graph cache is bloated with stale project graphs — prune it and retry.

## Workflow: Issue → Plan → Approve → Implement → PR

**Every task follows this loop, and every task gets an issue.** The only steps a change may skip are 2 and 3 (Plan and Approve), and only when the **Fast lane** below says so — nothing else here is optional. The plan can be tiny if the task is tiny; the point is that intent is written down, agreed, and traceable. Tasks are tracked on the GitHub Project board ([PureCutCNC project #1](https://github.com/orgs/PureCutCNC/projects/1)), **not** in checked-in plan files.

1. **Issue.** Open a GitHub issue for the work (`gh issue create`). Add it to the Project board, set the area label and Size, and set Status to `Backlog` (or `Ready` once planned).
2. **Plan.** Before changing any code, write the plan **in the issue** — in the body, or a follow-up comment if it grows. Do not create a `planning/*_Plan.md` file; the issue is the plan's home. **Fast lane: skipped — check below before you write a plan.**
3. **Approve.** Share the issue with a PureCutCNC maintainer and **wait for an explicit "approved" (or equivalent) signal from that maintainer, recorded on the issue**. Approval from anyone else does not count — not the issue author, not the operator running your agent, and never the agent itself; an agent never marks its own plan "approved". For a maintainer's own agent the user is a maintainer; for an external contributor's agent the user is not, so post the plan on the issue and stop: no branch and no PR until a maintainer has approved it there. A PR whose issue has no maintainer approval may be closed, pending plan approval (#1265). Do not start implementation before approval. If the maintainer asks for changes, edit the issue and re-confirm. On approval, set Status to `Ready`. **Fast lane: skipped — do not ask.**
4. **Implement.** Branch (`<type>/issue-<NN>-<slug>`), set the board Status to `In progress`, and implement against the plan in the issue. If the plan changes mid-flight, edit the issue so it stays the source of truth.
5. **PR when done.** When work is complete and the build is green, open the PR with `Closes #NN` in the description, plus the **Manual impact** section written with the [`manual-impact` skill](.agents/skills/manual-impact/SKILL.md): the required `manual-impact-check` fails without it, and on merge it becomes an issue in the user-manual repo (#818). Move Status to `In review`. The PR is created at the **end** as the delivery — it is not where the plan lives.
6. **Merge.** Merging auto-closes the issue and moves the card to `Done`.

The GitHub mechanics behind these steps — issue creation, board wiring (Status/Size/Area), the R1 Priority field, status moves, PR labels — are scripted in the [`github-issues` skill](.agents/skills/github-issues/SKILL.md) (exact GraphQL/REST calls, field IDs, rate-limit rules). Load it before doing any of that; it exists because every one of those calls was re-discovered from scratch on #524/#535/#536.

Abandoned work: close the issue with a short reason; the board moves it to `Done`/closed. No file cleanup needed.

### Fast lane (waives steps 2–3 only)

A change that provably cannot affect machine output, saved projects, or the gates themselves may skip **Plan** and **Approve**. Nothing else changes: still an issue first (the branch name needs its number), still a branch, still green `npm run build`, still a PR with `Closes #NN`, still the board. Every rule in **Build & Verify**, **Git & Branching**, and **Coding Standards** applies unchanged — license header, no `any`, unit tests for engine fixes, e2e when rendered DOM / menu wiring / dialog behavior changes.

Eligibility is mechanical, never a judgment call. The two halves are answerable at different times.

**Before you write anything — protected paths.** You already know which files you will edit. If any is protected, it is the full lane; decided, no script needed. However small the diff: machine output and safety (`src/engine/toolpaths/**`, `src/engine/gcode/**`, `src/machine/**`, `src/utils/units.ts`), the `.camj` format and its migrations (`src/types/project.ts`, `src/store/helpers/projectFormat.ts`, `src/import/camj.ts`), the frozen `ProjectStore` contract (`src/store/types.ts`), and the process/gate machinery itself (`AGENTS.md`, `PROJECT.md`, `ARCHITECTURE.md`, `CONTRIBUTING.md`, `.github/**`, `.claude/**`, the agent entrypoints (`CLAUDE.md`, `GEMINI.md`, `CONVENTIONS.md` and the `.*rules` files), the gate scripts under `scripts/`, `package.json`, `tsconfig*.json`, `eslint.config.js`). [`scripts/check-fast-lane.sh`](scripts/check-fast-lane.sh) owns the authoritative list — add to it whenever a new gate lands.

**After implementing, before you commit — size.** This needs a real diff, so it cannot be answered earlier. The script re-checks the paths too, so a file set that grew mid-implementation is still caught here:

```bash
npm run check:fast-lane
```

It measures against `git merge-base origin/main HEAD` and passes at ≤ 3 changed files and ≤ 25 changed lines (added + deleted). Test files (`**/*.test.ts(x)`, `e2e/**`) are exempt from both counts — never trim a test to fit the budget. Generated output (`public/icons.svg`, `package-lock.json`) is counted; if regenerating it blows the budget, take the full lane.

Green → skip Plan and Approve. Red → full lane: write the plan into the issue and wait for approval.

**Do not ask whether you may use the fast lane.** A green check is the authorization. Asking reintroduces exactly the round-trip the lane exists to remove.

**Label the PR `fast-lane`.** The `fast-lane-guard` CI job ([`.github/workflows/fast-lane-guard.yml`](.github/workflows/fast-lane-guard.yml)) re-runs the check on every labeled PR, so a labeled PR that does not meet the criteria cannot merge.

**Growing past the criteria converts the change to the full lane.** The check failing is the decision, not the author's read of it: stop before the next commit, write the plan into the issue, wait for explicit approval, drop the label. Never split a change across PRs to stay under the budget.

**Audit, monthly.** Every merged PR since the last audit must have either the `fast-lane` label or a maintainer's approval on its issue predating the branch's first commit — a PR with neither is a process escape.

```bash
gh pr list --state merged --limit 50 --json number,title,labels,mergedAt
```

Re-run the eligibility check against each labeled PR's merge base. If fast-lane PRs exceed a third of the window, the criteria are being stretched — tighten them.

## Scope Discipline

The loop above is for *work*. These rules keep it from being applied to things
that are not work, and keep an approved plan from being relitigated. Each exists
because its absence produced the same failure: a question answered with an
investigation, an approved feature reopened as an argument, and effort spent
proving a point nobody asked about.

**A question is not a task.** "Look at X", "why does Y do this", "what do you
think about Z" gets an answer in the conversation, in prose. No issue, no plan,
no board card, no numbers. The loop starts when the user asks for the work, not
when a topic comes up. Answering a question by opening an issue is the most
expensive way to say a sentence.

**One investigation pass.** Read what you need, then answer. Do not open a
second pass to audit the first, and do not re-derive a conclusion already
reached in this session. A push-back from the user or newly landed code is a new
pass with a reason; nothing else is.

**Do not produce numbers you did not measure.** No estimated tables, no invented
percentages, no ratios assembled from guesses. With no measurement in hand, say
what is true in words or say you do not know — an unfollowable table of figures
is worse than the sentence it replaced. **Performance assertions** below is the
only place in this repo where a measurement belongs in the deliverable, and it
applies only where it says it does.

**The approved issue is the contract.** After approval, implement it. If
implementation shows the plan is wrong, stop and say so in two or three
sentences, then wait. Do not re-analyse it into a different design, and do not
build something other than what was approved because a better idea arrived late.

**Abandonment is the user's call, never yours.** Do not revert working code,
close an approved issue, or declare an approved feature not worth building on
your own judgment. Raise the concern in a sentence and wait for an answer. "I
decided it wasn't worth it" is not a status an agent may report on approved
work.

## The Backlog Contract

The workflow above governs how work *enters*. This section governs how it
*leaves* — because without it the tracker fills with unranked cards faster than
they can ever be worked. It has happened twice: a root `TODO.md` grew until it
was migrated wholesale into 27 issues (#185–#211) in one sitting, and those sat
unranked for nine weeks. Converting a list into cards does not convert it into
decisions.

Five rules. Four are enforced by
[`.github/workflows/backlog-hygiene.yml`](.github/workflows/backlog-hygiene.yml)
(logic in [`scripts/backlog-hygiene.ts`](scripts/backlog-hygiene.ts)), so they
hold whether or not anyone is paying attention.

### R1 — Every open issue carries a Priority

Priority is GitHub's **native organization issue field**, not a project field.
It lives on the issue itself, so it shows on the issue page, survives outside
the board, and is filterable straight from the issues list. The project board
projects the same field, so the board and the issue can never disagree.

| Priority | Meaning | Cap |
| --- | --- | --- |
| `Urgent` | Broken, blocking, or actively in progress | 5 |
| `High` | Committed to the current release cycle | 10 |
| `Medium` | Real and accepted, but unscheduled | uncapped; decays |
| `Low` | Kept only while someone is actively arguing for it | uncapped; decays |

`Medium` and `Low` both decay. There is deliberately no permanent "Someday"
tier — that bucket is where backlogs go to rot. Anything that cannot be argued
to at least `Medium` today should be closed today; closed is not deleted, and
closed issues stay searchable and reopenable forever.

The caps are the point, not decoration: more than five `Urgent` means nothing is
urgent, more than ten `High` means nothing is committed. Anything without a
Priority is labelled `needs-priority` automatically.

### R2 — Decay: 60 days quiet, 14 days' notice, then closed

An open issue that is **not** `Urgent` or `High` — i.e. `Medium`, `Low`, or
unprioritized — and has had **no activity for 60 days** gets a `stale` label and
a comment. If nothing happens in the next **14 days**, it is closed as *not
planned*. Any comment, edit, label, or priority change resets the clock.

Keeping something alive costs one sentence. That is the design: the sentence
*is* the act of valuing it.

Never decays — external reports (R3), `Urgent`/`High`, anything with an
assignee, anything past `Backlog` on the board, `pinned`, and the
contributor-ready labels `help wanted` and `good first issue`.

The bet this rule makes is that **closing a speculative item costs nothing,
because the ones that matter come back with better evidence than the original
filing**. That is not a hope; it is the observed behaviour of this tracker.
#196's polish list contained `[ ] Non-rectangular tabs`, untouched from
2026-06-25. On 2026-08-02 an outside user filed #414 — smooth tabs — with a
working branch and a screenshot.

**This bet covers *unstarted* filings only.** Once something is planned,
approved and started it leaves R2's scope entirely, and "closing costs nothing"
stops applying to it — see **Abandonment is the user's call** above.

### R3 — External reports are marked automatically and never decay

Any issue opened by someone whose `author_association` is not
`OWNER`/`MEMBER`/`COLLABORATOR` is labelled `external-report` on arrival.

This is the most valuable rule here because it requires no discipline at all.
Roughly 6% of this repo's issues come from outside, they are the highest-signal
ones, and before this label they were visually identical to our own speculation.
The digest tracks any that have gone 14 days without a reply.

### R4 — One weekly digest that cannot itself become clutter

The workflow **rewrites the body** of the single issue labelled
`backlog-digest`; it never comments, so it never grows. It reports counts per
Priority, cap breaches, unranked issues, external reports awaiting a reply, and
— importantly — **what will go stale in the next 14 days**, so a rescue is
always possible before the warning, not after.

### R5 — Intake: do not file speculative scope as an issue

Open an issue only for work that is:

1. a defect, or
2. externally requested, or
3. something you intend to start this cycle.

Ideas that are none of these do not get a card. This is the only rule with no
mechanical enforcement — R2 is its backstop. Speculative issues filed anyway
decay in 74 days without anyone lifting a finger.

### Operating notes

- Both the 60/14 windows and the caps are constants at the top of
  `scripts/backlog-hygiene.ts`. Change them there, not by hand-editing issues.
- The script **defaults to a dry run**. `npx tsx scripts/backlog-hygiene.ts`
  prints exactly what would change; `--apply` mutates.
- The run needs no special token. Priority is read from the native issue field,
  which the default Actions `GITHUB_TOKEN` can see. Board `Status` is optional
  enrichment worth one extra decay exemption ("someone is already on it"); if
  the token cannot read Projects v2 the script logs that and continues.
- Carried over from the #374 audit, which was itself buried before it could be
  acted on: **when a finding cites code, cite symbol names plus the commit SHA
  it was verified against, and treat line numbers as a hint.** Every single
  `file:line` reference in that audit had gone stale, and two files had moved
  directory. This governs a finding you write down — an issue, a PR, a review
  comment — not the length of a chat reply.

## Build & Verify

```bash
npm run docs:check     # Active-doc links, planning metadata, and agent entrypoints.
npm run build          # Full build (docs + lint + icons + tsc + tests + vite). Run this before committing.
npm run build:gates    # The same phases minus `test` (`npm run build -- --skip-tests`), ~1.5 min instead of ~8.5
npm test               # Run the structural test suite (every src/**/*.test.ts via tsx)
npm run test:e2e       # Playwright browser smoke (PR CI gate; starts its own Vite dev server)
npm run dev            # Vite dev server (do NOT start this unless asked — the user runs it themselves)
npm run lint           # ESLint over supported source only: src, vite.config.ts, and build/test scripts
npm run lint:scripts   # Optional: lint the one-off diagnostic scripts in scripts/ (not a quality gate)
npm run sync-icons     # Regenerate public/icons.svg from src/assets/icons/*.svg
```

Always run `npm run build` from the project root to verify changes compile before committing. `npm run lint` and `npm test` run automatically as part of the build, so a lint failure or failing structural test will fail the build.

**Pre-PR routine (#985).** The unit-test phase is most of the build's ~8.5 minutes, so a full build can run on GitHub's runners instead of your machine: run `npm run build:gates` plus the changed test files directly (`npx tsx path/to/file.test.ts`), push the branch, dispatch the PR workflow on it with `gh workflow run pr-check.yml --ref <branch>` and `gh run watch` (cloud sessions without `gh`: GitHub MCP `actions_run_trigger` with `run_workflow`, then `actions_get`), and open the PR once that run is green. A local `npm run build` remains a valid alternative; PR CI is unchanged and is still the merge gate. Do not start the dev/preview server unless asked; `npm run test:e2e` owns its temporary dev server when you intentionally run the browser smoke.

**macOS and Windows unit tests run nightly, not on every push (#1329).** PR pushes run the unit suite on Linux only; the two `Unit tests - <os>` checks pass on a deliberate skip. Add the `full-ci` label to a PR whose change may behave differently on another platform — file paths and separators, line endings, Tauri or the desktop shell, process or worker spawning, timing-sensitive tests — and it runs both platforms' shards now and on every later push (`native-unit-tests-pr.yml`; a dispatch of it runs them on any branch). Otherwise `native-unit-tests-nightly.yml` runs them on `main` and opens an issue when they fail.

`npm run test:e2e` is a separate PR CI gate, not part of `npm run build`. User-facing UI or workflow changes should add or extend an `e2e/*.smoke.spec.ts` test when the behavior depends on rendered DOM, menu wiring, dialogs, or browser-only boot paths. If lower-level structural tests are sufficient, say so in the PR description so the lack of e2e coverage is deliberate.

**CI runs every spec.** CI runs e2e against the `npm run build:e2e` bundle as shards split by test, and the required `e2e` check fails unless the shards ran every test that `playwright test --list` finds exactly once (#1357). A new spec needs no registration. In the page, a spec loads app modules with `window.__pcImport('/src/…')`, never `import('/src/…')`, which only the dev server answers; `src/e2eSeamModules.ts` lists them and its test fails on a missing one. Seam code is guarded by `__PC_TEST_SEAM__`, not `import.meta.env.DEV`. The one exception is a flaky test with an entry in `e2e/quarantine.json` (owner, issue, expiry at most 30 days out), which the check skips until that date while a nightly run keeps running it. Only the maintainer adds an entry; an agent never quarantines a test to get a PR green (`e2e/README.md` § Quarantine).

**A known-failing test is annotated, never deleted or excluded from the run.** Both annotations take the test declaration — `test.fixme('title', fn)` — because a bare `test.fixme()` is a *scope* modifier that silently disables every test in the enclosing `describe`. Use `test.fail()` only when the failure is genuinely deterministic: it reports "expected to fail, but passed" the moment the test succeeds, which is a useful prompt to remove the annotation but a false alarm if the test is merely flaky. When in doubt use `test.fixme()`, and prove determinism before choosing `test.fail()` — a failure that depends on `--workers` is a flake, not a deterministic failure. Either way the annotation carries its issue number in a comment so it stays greppable and cannot decay into an anonymous permanent skip.

### Performance assertions

**Scope:** applies *only* when writing a timing assertion into a test. A ratio
against invariant work, never an absolute millisecond budget, and always inside
`runPerfGate` so it runs only under `PURECUT_PERF=1` (`npm run test:perf` and the
nightly perf workflow), never in `npm test` (#1357). The full recipe
(including why CPU time still drifts, the `cpuRatio` helper, and two worked
examples) lives in [`docs/PERF_ASSERTIONS.md`](docs/PERF_ASSERTIONS.md) — read
it before writing a timing assertion.

## Git & Branching

- **Never commit directly to `main`.** All work lands through a feature branch + PR — even a one-line fix. This holds even when a request says "commit here", "commit and push", or "no PR": "no PR" means *don't open a PR yet*, not *commit onto `main`*. Branch first (`git checkout -b feat/<change>`), commit there, push the branch.
- Only commit on `main` if a human explicitly says "commit on `main`" / "commit directly to `main`".
- **Enforcement (Claude Code):** a `PreToolUse` hook — [`.claude/hooks/block-default-branch-commit.sh`](.claude/hooks/block-default-branch-commit.sh), wired in [`.claude/settings.json`](.claude/settings.json) — blocks any `git commit` while `HEAD` is on `main`/`master`. Commits on other branches pass through untouched.
- **Other tools (Codex, plain `git`, humans):** that hook only binds Claude Code sessions. Codex must follow this rule by reading this file (AGENTS.md). For tool-agnostic enforcement, a native git `pre-commit` hook can be added under a committed `.githooks/` dir + `git config core.hooksPath .githooks` — not set up yet.
- **Rebase onto current `main` before opening a PR**, and again before asking for a merge if `main` has moved. Run `git fetch origin && git rebase origin/main`, then re-run `npm run build`.
- **A conflicting PR gets no CI at all.** `pr-check.yml` runs on the merge ref, which GitHub cannot compute while the branch conflicts — so the `build` and `e2e` jobs never start. `gh pr checks <NN>` reporting *"no checks reported"* means **unverified**, not *pending*. This is not cosmetic: PR #380 sat with a TypeScript error nobody saw because a stale base suppressed the whole gate.
- **Enforcement (all tools):** the `main-requires-pr` ruleset requires the `build` and `e2e` checks to pass **and** the branch to be up to date with `main` before merging. Unlike the commit hook above, this binds every author — Claude, Codex, and humans. Use GitHub's **Update branch** button or auto-merge when `main` moves under an open PR.

## Communication Style

Applies to every agent in this repo — the main session, in-process subagents,
and delegated workers (Codex, opencode, the DeepSeek worker, etc.) alike.

**Replies are short by default: under 200 words, no headers and no tables.**
This binds every kind of reply, not only a finished task. An answer to a
question, a review, an investigation and a status readout are the ones that
actually run long, and they are covered here. Go longer when the user asks for
depth, or asks for a list they want enumerated — not because the work was big.

- **Length scales with the work.** A one-line fix gets a one-line summary, not a
  paragraph. Twenty measurements do not entitle a reply to twenty lines.
- **Offer the detail, never append it.** When there is more, say so in one
  sentence and stop: "there are four more findings — want them?" beats four
  more findings.
- **Lead with the outcome in natural language.** What is true now, then only the
  check or caveat that matters. No preamble, no restating the request, no
  narrating progress, tool output, or internal process.
- **Close testable work with a testing handoff.** When a reply reports an
  implementation or any other change the maintainer can test, it says briefly
  what changed and what to test — the behaviour to check and where it shows up
  (a UI panel or flow, a fixture, a spec) — then gives the exact worktree path
  and branch and the code locations that matter (`file:line` or symbol names).
  Describe the test surface only; do not add instructions for launching the
  app. When nothing needs manual testing, say so in one line and name the
  automated check that covers it, if one does. The handoff is prose inside the
  short reply, not a report block.
- **Evidence you must hold is not evidence you must print.** The Task Router's
  "Required evidence" column and the citation rule in **Operating notes** say
  what you must have verified before speaking, not what the reply must carry.
  Give the conclusion; produce the workings when asked.
- **Make a needed decision easy to see.** Ask in the first sentence, in ordinary
  language. Do not bury a question in a recap, and do not end a completed task
  with an implied wait.
- **No full local paths on GitHub.** Issues, PRs, comments and review text
  never contain a full path to a user's own files (a home folder, a checkout or
  a worktree). Use repo-relative paths (`work/bolt-test-01.camj`, `src/...`),
  and `<worktrees>/<slug>` or `<primary checkout>/` for local folders. Paths to
  OS things (`/etc/...`, `/usr/lib/...`, `/tmp`, `C:\Windows\...`) are fine.
- **Challenge constructively.** State the concern, offer an alternative, give the
  trade-off in a sentence. Once the user picks a reasonable direction, implement
  it rather than reopening the debate. Raise a true safety, authority, or scope
  blocker plainly and ask for the specific decision needed.
- **Stay on the task at hand.** Don't chase tangential findings mid-task. Flag
  an out-of-scope issue in one line at the end, or as a follow-up issue.
- **Keep structured reports internal.** The
  `STATUS/COMMIT/CHANGED_FILES/CHECKS/RISKS` block is for delegated workers and
  managers, not for user-facing replies. It carries implementation metadata;
  the manager translates it into the natural summary above.

## Execution Modes

Two independent choices: **where** the work happens, and **who** does it.

**Where — default to an isolated worktree.** New work starts in its own `git worktree` on its own branch unless the user says otherwise. This includes fast-lane changes: the reason is parallelism, not diff size. A worktree lets several branches be in flight at once without one agent's edits, build artifacts, or checkout state disturbing another's, and a one-line fix benefits from that as much as a large change does. Create it outside the repository directory, and do not commit the path.

**Hard rule — a worktree is never created inside a checkout of this repository** (issue #637). Not inside the primary project folder, not inside another worktree, and not inside a dot-directory of either (`.claude/worktrees/`, `.tmp/`, …) — a leading dot does not put it outside. There is no exception for a scratch tree, a delegation slice, or one removed afterwards: a nested worktree pollutes the parent's `git status`, breaks scripts that derive paths from their location, recurses, and makes cleanup ambiguous.

All task worktrees live under an external base, outside every checkout:

```
<parent-of-repo>/worktrees/<repo-name>/<branch-or-slug>
```

This is contributor-agnostic by construction: the base is always a sibling of whatever directory holds the checkout, on any machine, with nothing configured. `PURECUT_WORKTREE_BASE` is an escape hatch for a different layout; if set, it must be an absolute path, and `scripts/dispatch-task.sh` validates both the default and the override against every registered checkout (symlink-resolved), refusing to create a worktree inside one.

A fresh worktree has no `node_modules`. Symlinking the primary checkout's copy avoids a full install:

```bash
ln -s <primary-checkout>/node_modules node_modules
```

**Do not symlink when the branch changes `package.json` or `package-lock.json`.** A dependency change needs its own real install; a symlinked tree resolves against the primary checkout's dependency set and would build against the wrong one.

**Who — delegation is optional. Use the simplest mode that fits the approved issue and the user's direction:**

- **Direct implementation:** one agent owns discovery, edits, verification, and
  delivery on the issue branch.
- **Built-in subagents (in-process):** subagents provided by the agent's own
  harness (its built-in task/subagent mechanism — same model, same session) may
  be used proactively for parallel research and for bounded implementation
  slices once the design is established and interface seams are frozen.
  Partition slices by file ownership: in-process subagents share the working
  tree, so overlapping edits conflict. No explicit authorization needed — the
  explicit-authorization rule in **Delegated slices** applies only to the
  external worker harness.
- **Delegated slices (external worker):** use only when the user explicitly
  authorizes delegation and the task divides into bounded, independently
  reviewable slices. Follow
  [`.agents/skills/manager-delegate/SKILL.md`](.agents/skills/manager-delegate/SKILL.md);
  the manager owns the real diff, verification, integration, and credentials.
- **Review/diagnosis:** stay read-only unless the user separately authorizes a
  fix. Report evidence and exact checks; do not turn review into implementation.

Regardless of mode, one owner remains accountable for the issue plan, scope,
repository state, test evidence, and final handoff. A worker report or generated
patch is input to review, not proof of completion.

If the user asks to resume work — including through the agent-native `resume-work`
skill or command — run `npx tsx tools/resume-work/run.ts` from the repository
root, read its briefing, and continue from that context. See
[`tools/resume-work/README.md`](tools/resume-work/README.md) for the invocation
route supported by each agent.

## Assigned-Task Intake

Before editing:

1. Identify the requested outcome, acceptance criteria, and explicit stop point
   from the approved GitHub issue and current user direction.
2. Load only the authoritative context listed in the task router below.
3. Inspect the current implementation and repository state; do not implement
   from an old plan or assumed architecture.
4. State any scope-changing assumption. Ordinary implementation details can be
   resolved with best judgment.
5. Choose focused checks before editing and run the full required gate before
   delivery.

## Task Router

| Question or task | Read first | Required evidence |
| --- | --- | --- |
| Product scope, users, terminology, safety | [`PROJECT.md`](PROJECT.md) | Product contract plus current UI/tests when claiming shipped behavior |
| Repository orientation | [`INDEX.md`](INDEX.md), then nearest area `INDEX.md` | Current files and graph results |
| Architecture, data model, cross-cutting invariant | [`ARCHITECTURE.md`](ARCHITECTURE.md) | Live types/implementation and focused tests |
| Area-specific design | [`planning/INDEX.md`](planning/INDEX.md), then one matching current design reference | Design metadata and current implementation |
| One task's scope or plan | Approved GitHub issue | Issue body/comments and board status |
| React UI or canvas interaction | Component area index and relevant current tablet design | Focused logic tests; e2e/manual tablet checks when rendered behavior changes |
| CAM, geometry, simulation, or G-code | Engine area index and relevant current design | Focused engine fixtures plus `npm run build`; safety-sensitive assertions |
| Desktop/platform integration | [`planning/DESKTOP_DESIGN.md`](planning/DESKTOP_DESIGN.md) and `src/platform/` | Browser fallback plus affected native check |
| Agent harness or delegated execution | This file, [`scripts/INDEX.md`](scripts/INDEX.md), and the named skill | Actual diff, independent verification, and explicit dispatch approval |
| Cutting a release (RC, publish, desktop builds, manual) | [`RELEASE.md`](RELEASE.md) | Release tag on current `main`, installers on the release, docs checks green |

**Required evidence** is what you must verify before you speak — not what the
reply must contain. See **Communication Style** above.

## Key Architecture

Read `ARCHITECTURE.md` for the full picture. The critical points:

- **State:** All project mutations go through `src/store/projectStore.ts` (Zustand). Never mutate state directly.
- **2D geometry:** `clipper-lib` (integer math — always use the internal scaling factor).
- **3D preview:** `manifold-3d` WASM for CSG, rendered via Three.js.
- **Coordinate system:** Internal uses screen coords (Y increases downward). Machine/G-code uses Cartesian (Y increases upward). The `MachineOrigin` and G-code export handle inversion.
- **Units:** Project can be `mm` or `inch`. Check `project.meta.units` and use helpers in `src/utils/units.ts`.

## Structural Conventions (apply to all new work)

These are the patterns the `feat/core-arch-simplification` effort established. Build new code this way from the start so we don't have to refactor "files too big to touch safely" later — the `max-lines` ESLint guards on `App.tsx`/`src/app`, `src/store`, and `src/components/canvas` are ratchets (don't grow past them), **not** targets to fill. Historical migration detail is available in [`planning/archive/CORE_STATE_CANVAS_REFACTOR_Plan.md`](planning/archive/CORE_STATE_CANVAS_REFACTOR_Plan.md) when specifically needed.

- **Keep modules single-responsibility and small.** A file approaching its `max-lines` cap is a design smell — split before adding, don't bump the cap.
- **Big stores = composition root + slices.** `projectStore.ts` is a thin root that spreads per-domain `store/slices/*Slice.ts` (`createXxxSlice(set, get, deps)`) and pure `store/helpers/*`. The public `ProjectStore` interface in `store/types.ts` is a **frozen contract** — add behavior in a slice, don't widen the interface casually.
- **Big components = thin shell + per-interaction hooks.** Follow `SketchCanvas.tsx`: the shell owns shared refs/JSX; each interaction machine lives in its own `use*` hook that takes a typed `ctx` and returns only what the shell consumes. Public props/handle (e.g. `SketchCanvasProps`/`SketchCanvasHandle`) stay frozen.
- **Never put a whole hook-return object in a React dep array.** Hook returns (e.g. `dimEdit`, `fillet`, the slice objects) are recreated every render, so listing them makes `useEffect`/`useCallback`/`useMemo` fire every render — this caused two real "field gets wiped" regressions during the refactor. Depend on the **primitives** that actually gate the effect (`selection.mode`, `pendingAdd`, …); the `useState` setters and `useRef` objects you call are already stable. Add a `// eslint-disable-next-line react-hooks/exhaustive-deps` with a one-line reason when the linter wants the unstable object.

## Directory Layout

```
src/store/          Zustand state + slices
src/engine/toolpaths/   CAM logic (pocket, profile, v-carve, etc.)
src/engine/gcode/       Post-processors and G-code generation
src/components/canvas/  2D sketch canvas and interaction
src/components/viewport3d/  Three.js 3D preview
src/components/simulation/  Voxel-based toolpath simulation
src/import/         DXF, SVG, and STL importers
src/text/           Text-to-geometry conversion
src/types/project.ts    Core data model definitions
```

## Coding Standards

- Every `src/**/*.ts` / `*.tsx` file (including tests and `.d.ts`) starts with the Apache 2.0 license header — copy the exact comment block from any existing source file
- Strict TypeScript — no `any`
- React + vanilla CSS (no UI component libraries)
- New engine features or bug fixes must include unit tests
- Do not add Co-Authored-By lines to commits
- Do not append "Generated with [tool name]" or similar attribution footers to PR descriptions

## Icon System

Icons are **SVG-first**: each icon is an editable standalone SVG in `src/assets/icons/<name>.svg`. Running `npm run sync-icons` assembles them into the `public/icons.svg` sprite sheet. Never edit `public/icons.svg` directly. See [`src/assets/icons/README.md`](src/assets/icons/README.md) for sizing/colour conventions and how to add an icon.

## STL / 3D Mesh Import

STL files are imported via `src/import/stl.ts`. The pipeline:
1. Parses the binary/ASCII STL into a triangle mesh (`src/engine/importedMesh.ts`)
2. Supports axis orientation swaps (`none`, `yz`, `xz`, `xy`)
3. Extracts a silhouette profile for 2D sketch representation
4. The mesh participates in surface roughing/finishing toolpath generation (`src/engine/toolpaths/roughSurface.ts`, `finishSurface.ts`)

## Planning & Design Docs

Active tasks, backlog, and tech-debt live on the [GitHub Project board](https://github.com/orgs/PureCutCNC/projects/1) — see the workflow section above.

`planning/` now holds **durable design & reference docs only** (the "why" behind the data shapes, algorithm references, area-specific design). Check [`planning/INDEX.md`](planning/INDEX.md) for the one that matches your area before starting feature work — these take precedence over general defaults. They are living reference, not task trackers; update them in the same commit when you change the behavior they describe.

## Data Format

The native file format is `.camj`. Core types are in `src/types/project.ts`:
- **Project** — root object containing metadata, stock, feature definitions,
  feature instances, tools, operations, and machine setup.
- **FeatureDefinition** — canonical untransformed geometry and shared kind,
  operation, text, mesh, and dimension data.
- **FeatureInstance** — lightweight tree row with `definitionId`, placement,
  visibility/lock/name, constraints, and Z bounds.
- **ResolvedSketchFeature** — derived world-space runtime view used by geometry,
  rendering, editing, CAM, and export reads; never serialize it into format 3.0.
