# Target: `project`

A **project** is a repository the user registered with BOS (Settings → Repositories). BOS **drives** it but does not **host** it.

That is the whole definition, and every rule below is a consequence of it. Nothing about a project is installed, bundled, served or previewed by BrowserOS. It is not an app, it is not an item, and it is not part of BOS's source. It is the user's own repository — a game, a backend service, a data pipeline, a CLI — which BOS has been asked to work in.

## How to tell

If the thing being changed is listed in Settings → Repositories, it is a project. If the work would change BOS itself — Settings, the desktop, an API route, a built-in app — it is `bos-core` or `builtin-app`. If it is a self-contained thing to be installed INTO BOS, it is a `marketplace-item`.

The question is never "what kind of software is it" — a project can be anything. The question is "whose repository does this land in".

## The branch

A project feature branch is **`prj/<kebab-slug>`**, and it exists **only in that project's repository**. BrowserOS's own `bos/` prefix is unchanged and unrelated.

This is not cosmetic. BOS's preview machinery — preview restoration, the top-bar version list, feature-branch reclamation, and the Supervisor's own guard — all match on `bos/`, so a `prj/*` branch is invisible to every one of them with no exception written anywhere. A branch named `bos/<something>` that is "really" for a project is the shape of the original failure: it got a BrowserOS source worktree, a full copy of the data directory, a preview port and two `next build` runs, none of which had any relationship to the work.

Start one from Build Studio (right-click the project row → **New feature branch…**) or with `dev_branch_request` using scope `repository` and the project's id. You never name the prefix: it follows from the scope, and there is no way to say otherwise.

## Where the code goes

**At the repository root, wherever that project's own conventions put it.** A project is reached at `/Projects/<id>` through the ordinary `file_*` tools, rooted at the repository itself.

If the project keeps specifications, they are in the subdirectory its method declared — commonly `openspec/` or `specs/` — which is **one folder among its source**, not the root of anything. Reading that backwards is the specific error that produced the incident this shape exists to prevent: an agent told it was looking at "spec stores" concluded the spec folder was the repository root and wrote an entire three.js game outside any repository.

`/Specs/<project-id>` is retired and refuses by name. If you reach it, the error names the path to use instead.

## Building and running it

**BOS does not.** There is no build command, no health check, no preview, no port, and no promote. The project is built, run and tested with its **own** toolchain — read it from the project itself (`package.json`, `Makefile`, `README`) and run it with the ordinary command tool, exactly as a developer would.

This cuts both ways, and the second half matters more:

> **BOS gives you no green light.** Nothing in the system will tell you the project works. Any claim that it does must come from a command YOU ran, in the project, whose output YOU read.

Three consecutive delegations in the observed run reported verified, working results for a game that died on load. There was no build gate to catch it because there is none to have.

## Finishing

Commit → merge → push. Merging a project branch merges it into **that project's own default branch** — what its remote calls default, not whatever happens to be checked out — pushes to its configured remote, and removes the branch and its worktree. BrowserOS's base branch is not advanced and BrowserOS is not rebuilt.

Report commits and branch. Never report a build state, a preview, or a promote: BOS has no stake in this change and saying otherwise is a false statement about the system.

## Credentials

Never supply one. BOS recorded a credential for the repository when it was registered, and every git operation against it resolves from the remote's URL. If a push fails for want of a credential, that is a bug to report — not a reason to paste a token into a tool call, where it is persisted in the conversation file forever.

## What does NOT apply

Everything in `target-bos-core.md` and `target-marketplace-item.md` about previews, promotion, installation, facets, `app_build`, the marketplace manifest, and BOS's data directory. A project has none of it.

`contentOnly` does not apply either. It means "standalone content generation in a scratch directory", which is for marketplace item content — a project has a real repository and its code belongs in it.
