# Build Studio

Build Studio is where you turn ideas into **specifications** and then into features. It
is the home of BOS's Software-As-A-Prompt workflow: every feature is described by a spec
(using GitHub spec-kit) before it is built, and the building is delegated to the
Developer.

Keep known gaps and open decisions with the specification they affect. The
store's overview links to the specs that own BrowserOS features.

On startup, the Supervisor moves eligible older spec-kit app specs into
numbered feature folders in your own marketplaces, including checkouts you
registered by symlink. Apps bound to another method keep their layout.

## The window

Three panes, side-by-side. **Drag the dividers** between them to resize the tree and the
chat; the widths are remembered next time you open the app.

- **Left panel** — a tree of everything under `specs/`, organized into **Projects**: pick
  a Project to group related features together (e.g. everything for one app), with plain
  sub-folders allowed underneath for further organization. Each feature folder holds its
  artifacts (`spec.md`, `plan.md`, `tasks.md`, …). Use the refresh button to reload it.
  Each of **your marketplaces** has its own heading, named after it, listing the apps in
  it — one entry per app, holding its **features**: an app is a project of numbered
  features (`001-…`, `002-…`), each with its own spec and phases, like a Project's. To
  start a new feature of an app, ask the assistant ("add high scores to Falling
  Blocks"); it creates the app's next feature folder and specifies it there. A heading is there even before the
  marketplace has any apps: right-click it and choose **New app in <marketplace>…** to
  create one there — the branch it starts is tied to that marketplace. A spec you
  **adopt** from the Marketplace lands under one of them too, as a new app of your own;
  if you have more than one marketplace, the branch dialog asks which (**Create it in**).
  No marketplace yet? Add one in
  [Settings → Repositories](../settings/repositories.md#your-marketplaces). Each store heading carries a branch badge: the feature branch its
  edits ride, **not on this branch** when the selected branch was made for other work,
  or **no branch selected** when none is.
- **Centre panel** — selecting a feature shows its **phase graph** above the open
  artifact, and its task progress. Selecting an artifact shows it rendered, with an
  **Edit** button for quick changes. See [Reading the phase graph](#reading-the-phase-graph).
- **Right panel** — the **Build Studio agent chat** (the assistant pinned to the Build
  Studio agent, with its own conversation list). When the agent creates or edits a spec it
  will **open it in the centre panel** for you and refresh the tree, so you always see what
  it is working on.

### Reading the phase graph

The graph shows the unit's phases, coloured by state: green is done, amber is available
(or in progress), red is blocked, and faint does not apply. A dashed border marks an
optional phase. Each phase sits one column after what it depends on, so phases stacked in
one column can run at the same time. A phase that depends on nothing keeps its place in
the method's order. The names, states and links are the unit's own method's.

- **Collapsed** (the default), the graph is one row: each column shows the phase on the
  method's main path, and the column's other phases are small dots in their colours.
  Hover over the dots to see their names.
- **Hover** over the row to see the whole graph. It floats over the artifact, so nothing
  moves.
- **Pin it open** with the chevron at the end of the row; it stays open for every unit
  until you collapse it again.
- **Click a phase** to open the file it wrote, when there is one. The tooltip says which.
- The **?** explains the colours and lines. A violet line is a gate the method enforces;
  a white one means the phase reads the other's file; a dashed one means it usually
  comes next.

**spec-kit comes in two workflows.** *GitHub Spec Kit* is spec-kit as GitHub ships
it — its own commands, run by the agent, and its `.specify/` folder in your
repository — for software you build here and use elsewhere: it is what a
registered repository gets. *spec-kit · BOS* is BOS's own pipeline for things that
run in BOS — BOS's specs and your marketplace apps — and what those get unless you
choose otherwise in the method picker. Both follow GitHub's releases: Workflows →
GitHub Spec Kit → **Updates** updates spec-kit · BOS too.

*spec-kit · BOS* runs the same spec-kit steps — constitution, specify, clarify,
checklist, plan, tasks, analyze, implement, converge — and adds four of BOS's own,
which the assistant offers at the right moment and runs only if you want them:

- **UI design** after specify: the UI Designer draws a `mockup.html`, using BOS's style
  guide;
- **Design** before plan: the Architect writes a `design.md`, and the Architect
  Reviewer checks it once (`review.md`). Worth it for a service, a change across
  several parts of BOS, or when it is unclear what kind of thing is being built;
- **Test** after implement: the tests run and the result is written to
  `test-results.md`. The step is done when the record says it passed.

You never type a command: say what you want ("let's specify a search box", "plan it",
"go ahead and draft it"), and the assistant runs the step and stops for you after each
one.

If a unit's **App Target** — the kind of thing its requirements say it builds
(`bos-core`, `builtin-app`, `marketplace-item`) — disagrees with where it is, an
amber pill at the end of its title row says so: an app's spec written into
`user-specs`, a BOS change in an app's own specs, or work on a branch made for
something else. Hover it for the full sentence and what to do; click it to keep
the sentence open. A unit that agrees, or says `n/a`, shows nothing.

If a unit's own workflow cannot be worked out (an OpenSpec change naming a schema that
does not exist), the reason shows in place of the graph.

## Working on a Project

Before editing anything inside a Project, **activate** it: right-click the Project in the
tree and choose **Activate** (pick a branch name the first time; resuming later is
one click). This creates a dedicated git branch + workspace for that Project, so your
in-progress work never touches anyone else's. A Project shows its active branch name in
the tree, or "inactive" when it isn't. Right-click again for:

- **Discard** — abandon the Project's current branch and workspace (asks for
  confirmation first).
- **Push feature branch** — send the branch to a configured remote.
- **Rename** / **Delete** on a file — only available while the owning Project is active.
- **View history** — every past version of a file, with a one-click **Restore**; this
  works even when the Project is inactive.

## Deleting things from the tree

Right-click **any folder** — a Project, a plain folder, or a feature — in a writable
store and choose **Delete…**. The confirmation first tells you what would go
("This removes 2 unit(s) and 4 file(s)"), and nothing is removed until you confirm —
including for an empty folder, which still asks and reports a count of 0. The folder and
everything inside it lands as a commit on your active feature branch.

Files are deleted the same way, from their own right-click menu.

If a deletion is refused — a read-only store, a frozen/archived section, or an active
branch that does not cover that store — the confirmation **closes** and the reason
appears once in the banner above the centre panel. You are never asked to confirm the
same failing delete twice. Where Build Studio can already tell the delete would be
refused (the branch you have selected was created for different work), **Delete…** is
greyed out with the reason instead.

The special **"BOS"** Project (BrowserOS's own specs) works a little differently — it
uses the same feature-branch controls as the rest of BrowserOS (Settings → Versions),
since a spec and the code it describes are promoted together.

## Authoring specs

Just describe a feature in the **chat on the right** (or open the normal Assistant and ask
it for spec work — it delegates to the Build Studio agent). It will:

1. **specify** — create `specs/<project>/<NNN-feature>/spec.md` from the template.
2. **clarify** — run a Socratic "grill me" session (one question at a time, no cap) and record the confirmed decisions in the spec.
3. **plan** / **tasks** — produce `plan.md` and `tasks.md`.
4. **implement** — hand the work to the **Developer**, which writes the code on a feature
   branch.
5. **analyze** / **converge** — check that the spec and the code still agree.

You stay in control: review each artifact in the app, edit it directly, and approve
before moving on.

## Methods: their map, workflow, setup and updates

Each installed method (spec-kit, BMAD, OpenSpec) is listed under **Workflows** at the
top of the tree. Open one for its tabs:

- **Map** — for a method that describes itself (BMAD, OpenSpec): every workflow of the modules
  you selected, in the method's own stages, with who runs it, a ★ on the ones the
  method requires, solid arrows for "comes before" and dashed ones for "usually
  next". The workflows you can run at any point sit in a row of their own. Pick a
  **size of work** (a small change, one feature, an epic, a product) to light up the
  workflows it uses, or a **module** to see only its workflows. Click a workflow for
  what it does, who runs it, what it writes and what comes before and after it.
  **Open workflow** (or a double-click) shows inside it: its steps, where it waits
  for you (✋), the helpers it starts — the ones that work at the same time are
  bracketed — how its review sends work back, and every setting with the key to
  customise it at. Under **Values**, pick a project to see what that project runs,
  with each value its overrides changed marked. With a project chosen you can also
  change what you selected — disable or enable a reviewer, add one, set a template or
  an output path, add a fact every run should know — for **this project** (committed
  with it) or **just me**. Each change shows what it will write before **Save**. Some
  things the method cannot change this way (removing an entry it ships, for
  example); it says so when you try. **People** shows who runs what.
- **Workflow** — its phases and how they depend on each other.
- **Schemas** (OpenSpec) — the workflows a method keeps in each project:
  - pick a project to see the ones it can use, and which is in use;
  - **Fork** one into the project;
  - **Use in this project**;
  - **Edit** a fork's steps: add, rename, move, remove, and what each requires.

  Every change shows the files it writes first, and is saved on the conversation's
  feature branch.
- **Setup** — the method's modules (tick the ones you want), its own install
  questions, and the projects that use it. Binding a store or Project to a method
  that needs supporting files (BMAD's `_bmad/`) installs them there. For your
  user specs, each Project gets its own; for a registered repository, they go at
  its root. Like every change, this is written on the conversation's feature
  branch. Setup shows whether each project has them, with **Install** to repair
  one. Saving updates the method's config in every project that has it, on the
  current branch, and names any it could not update. A module that another one
  needs is ticked with it and says so ("with Archive change"). Some methods ask
  for longer answers, such as a project context, in a text box.
  OpenSpec is the exception to "updates every project". Its `openspec/config.yaml`
  belongs to the repository once written, as with `openspec init`, so its Setup
  answers fill in a repository bound from then on.
- **Where a method can be used.** The method menu and **New app** offer a method
  only where it can run. OpenSpec runs in a registered repository and in a
  marketplace app, not in your BOS specs, and it cannot be your default method.
  An app created under OpenSpec keeps its specs in `items/<id>/openspec/`, and its
  changes show under it in the sidebar, as a repository's do.
- **Updates** — for a method that follows an upstream project (BMAD): **Check** for a
  newer release, **Review update…** to see what would change — every skill file and
  script that changed, which the method's agents follow and run in your projects,
  and exactly what was fetched (the npm package BOS verified, the commit a tag
  pointed at, each download's checksum) — then **Trust and activate**, or **Roll
  back**. The method's pack itself is never changed.

The assistant in Build Studio works where you are: the store and project you have
selected decide which method's skills it has. You never enable a method's skills
one by one.

## Good to know

- Build Studio only ever edits files under `specs/` — it never writes app
  code itself; implementation always goes to the Developer.
- Project-wide principles live in the **constitution**, at the path the active spec method declares (for spec-kit, `.specify/memory/constitution.md` inside the system store).
- New feature folders are numbered automatically (`001-…`, `002-…`) — numbering restarts
  for each Project.
