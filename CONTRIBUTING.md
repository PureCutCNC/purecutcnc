# Contributing to PureCutCNC

Thank you for your interest in contributing! This project is the result of a specific architectural and design vision. To ensure the project remains high-quality and consistent, please follow these guidelines.

## Our Philosophy
As the project owner and architect, I oversee the design, architecture, and quality assurance. I welcome contributions that align with the project's technical direction and user experience goals.

## Rules of Engagement

1. **Start with the authority chain:** read [`PROJECT.md`](PROJECT.md),
   [`INDEX.md`](INDEX.md), and [`AGENTS.md`](AGENTS.md), then load only the
   architecture or durable design reference for the area you are changing.
2. **Issue, plan, approval:** every change starts with a GitHub issue. Put the
   plan and acceptance criteria in the issue and wait for a maintainer's
   approval on the issue before implementation. Approval from anyone else —
   the issue author, or the person running an AI agent on your behalf — does
   not count, and an agent must never mark its own plan approved. A PR whose
   issue has no maintainer approval may be closed, pending plan approval; once
   the plan is approved on the issue, reopen or resubmit it. Checked-in
   `planning/` documents are not task plans.
3. **Branch and PR:** never commit directly to `main`; deliver completed work
   through a branch and a PR that closes the issue.
4. **Quality first:** run `npm run build` before committing. Run
   `npm run test:e2e` when rendered browser behavior or workflow wiring changes.
5. **Keep authority current:** update the nearest `INDEX.md` and the owning
   architecture/design document when a file responsibility or contract changes.
6. **The right to reject:** contributions may be rejected when they conflict
   with product scope, safety, architecture, or interaction direction.

## Where the project is going

PureCutCNC has its own design. It is not a copy of, or a drop-in replacement
for, any other CAD/CAM application. [`PROJECT.md`](PROJECT.md) defines the
product, its boundaries and what 1.0 means. If an idea conflicts with it, the
answer is no, or after 1.0. That holds even if the code is already written.

**Usually welcome**

- Bug fixes with a test that fails without the fix.
- Better results from operations that already exist: accuracy, safety,
  speed, fewer gouges or air cuts.
- Import of geometry or models from other tools, through Import Geometry.
- Support for common hobby and small-shop tools, machines and controllers.
- Translations, accessibility, and touch or tablet improvements.

**Discuss first, in one umbrella issue**

- A new operation, toolpath strategy, tool type or simulation mode.
- Anything that adds a new file format, a new workspace dialog or a new
  top-level command.
- Tool-life tracking and tool wear diagnostics.
- Several related features. Describe them together in one issue, a paragraph
  each, so we can agree on direction before you write a plan for any of them.

**Usually not accepted**

- Another application's workflow or project format as a first-class way to
  work in PureCutCNC. Import is fine, adoption is not.
- Manual overrides or extra options for something one automatic behaviour can
  handle. We prefer one sensible default to a settings panel.
- Production-shop features such as scheduling and job costing.
- Automatic feeds, speeds or machine limits (see the CNC safety contract in
  `PROJECT.md`).
- Anything on the post-1.0 list in `PROJECT.md`, until after 1.0.

## Working with AI agents

Contributions written with AI agents are welcome. You can produce code and
plans much faster than they can be reviewed, so review time decides the pace,
not your budget. To keep things moving:

- **Start with an issue we've marked for contributors.** Issues labelled
  [`help wanted`](https://github.com/PureCutCNC/purecutcnc/labels/help%20wanted)
  have an approved plan or written acceptance criteria and are open for anyone
  to take. [`good first issue`](https://github.com/PureCutCNC/purecutcnc/labels/good%20first%20issue)
  marks the small ones. Your first PR comes from one of these. Propose your own
  work after your first PR is merged, using the tiers above. Work that was
  already planned and approved before this rule is unaffected.
- **Claim an issue before starting.** Comment on the issue and the maintainer
  assigns it to you. If there's no PR within 14 days, the issue is unassigned
  and goes back on the list.
- **At most two PRs per contributor in review at once.** Draft PRs used only as a
  reference don't count, but they are not reviewed until their plan is
  approved.
- **Keep plans short.** A plan states the goal, the approach, the files and the
  tests. Leave out line-by-line derivations and constant values unless a
  decision depends on them.
- **Bring the evidence with the PR.** We review a PR once it has:
  - green CI (`npm run build` locally, or `pr-check.yml` dispatched on your
    branch);
  - for a bug fix, a test that fails when the fix is removed (say so in the
    PR);
  - for a visible change, before and after screenshots in the view where the
    change shows;
  - for a change on a hot path (toolpath generation, simulation, rendering),
    timings before and after on a realistic project.
  A PR missing any of these gets a one-line request and goes back to you.
- **Fix what you find, but keep it separate.** Report each defect you find in
  its own issue. Don't bundle fixes into an unrelated PR.

Over time, a contributor whose work in an area is consistently good may be
asked to review that area first. Direction and final approval stay with the
maintainer.

## Licensing
By submitting a Pull Request, you agree to license your contribution under the Apache License, Version 2.0.
