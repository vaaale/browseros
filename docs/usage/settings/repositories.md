# Repositories

**Settings → Repositories** is everything BrowserOS knows about as a git
repository: the specs it ships with, your own, your marketplaces of apps, and
any project you add yourself.

It answers two questions at a glance, because those are the ones that used to
need a click:

- **What kind of repository is this**, which decides what you can do in it.
- **Does it have work that is not saved or pushed**, which decides whether it is
  safe to walk away from.

---

## The kinds

A repository's **kind** is not cosmetic. It decides where a workflow is chosen
and what "a project" means inside it.

| Kind | A project is | You choose a workflow | Writable |
|---|---|---|---|
| **BOS specs** (`bos-system-specs`) | — | nowhere | no, ever |
| **Your BOS specs** (`user-specs`) | a folder / module | for the **whole store** | yes, on a branch |
| **BrowserOS source** (`bos-src`) | — | nowhere | yes, on a branch |
| **Marketplace** (yours — as many as you like) | each **item** | **per item** | yes, on a branch |
| **Project** (anything you add) | a folder / module | for the **whole repo** | yes, on a branch |

**BrowserOS source is BrowserOS's own code** — not a spec store, so it binds no
workflow. It is listed because it is a git repository like any other here, and
because "does BrowserOS itself have uncommitted work?" is exactly the kind of
question this page exists to answer without a click. The specs that drive
changes to it live in `user-specs`.

Two of the others read oddly until you see why:

**`user-specs` picks one workflow for everything in it.** It holds refinements
to a single product — BrowserOS — so one pipeline governs all of it. The folders
inside it (`build-studio/`, `assistant/`, …) organise the specs and scope feature
numbering; they are not separate pipelines.

**A marketplace picks a workflow per item.** One repository, many independent
products. Your document-processing app and your terminal app have nothing to do
with each other, so each binds its own.

---

## Your marketplaces

A **marketplace** here is one of **your own** — a git repository of apps (and
services, plugins, skills) that you can write to. You can have as many as you
like: a personal one, one you share with your team, a fork of a published one you
contribute to. Each is a row on this page and a heading in Build Studio, and the
Marketplace app lists them first, marked *(yours)*. No marketplace is special —
there is no default one.

Everything in your marketplaces is **yours**: their apps run without the consent
prompt a third-party marketplace's server code needs.

Marketplaces you only install *from* are different — you add those in the
Marketplace app, and nothing you author goes into them.

### Adding a marketplace

**Add repository** → kind **Marketplace**, then either:

- **Clone existing** — a git URL. The whole repository is cloned.
- **Create new** — an empty marketplace, with a first commit and a
  `marketplace.json` named after its id.

It asks for an **Id** — pre-filled from the repository's name when you clone.
The id is its folder (`data/user-marketplaces/<id>`) and **cannot be changed
later**: branches, remotes and your apps are recorded against it. The name you see
everywhere else comes from the marketplace's own `marketplace.json`, and that you
can change. A marketplace binds no workflow of its own — each item picks one — so
the dialog does not ask for one.

BrowserOS refuses, and leaves nothing behind, when:

- **The id is taken** — by another of your marketplaces, a repository on this
  page, a marketplace you install from, or BrowserOS's own source.
- **The repository is already here** — under any kind; `git@host:you/apps.git`
  and `https://host/you/apps` are the same repository.
- **It is a marketplace you already have** — its `marketplace.json` id is the
  same as one of yours, or one you install from.
- **Its items clash with yours.** An app's id names one app across all your
  marketplaces, so a repository holding an id another of your marketplaces
  already has is refused, naming them. That is also why a fork and its upstream
  cannot both be added here.

### Removing a marketplace

Removing one of your marketplaces **deletes** it — it lives inside BrowserOS, so
there is nothing to "forget". It is refused, naming what is in the way, while:

- an app you have **installed** comes from it — uninstall it, or move it to
  another of your marketplaces first;
- a **feature branch** is tied to it — promote or discard the branch first.

If it has commits no remote has, the dialog says how many before you confirm.

### If you used BrowserOS before multiple marketplaces

Before, you had exactly one marketplace, **User Apps** (`data/user-apps`). It is
now one of your marketplaces like any other, with the id **`user-apps`** — same
apps, same history, same remotes — at `data/user-marketplaces/user-apps`.
BrowserOS moved it for you the first time it started after the update (the
Supervisor does this before anything else), including every open feature
branch's copy of it.

A feature branch started **before** the update still runs the old code in its
preview, which looks for the old folder, so its apps do not load there. Update
the branch from base to fix it; the Supervisor's log names every such branch.

If you run BrowserOS **without** the Supervisor (`npm run dev` on its own), it
cannot move the folder itself: it starts without loading any app, plugin or
service and says why. Stop it, run

```
node tools/migrate/071-user-marketplaces.mjs
```

from the BrowserOS checkout, and start it again.

---

## Adding a repository

**Add repository** offers two routes:

- **Clone existing** — a git URL you already have.
- **Create new** — an empty repository, `git init`-ed here.

Then choose its **kind** and a **workflow**.

### A private repository clones with the credential you already gave BrowserOS

You do not paste a token into this dialog. Cloning uses the same credential
every other git operation uses — the provider you connected under
**Settings → Integrations → Git Providers** for a GitHub or GitLab URL, and for
any other host, the token you stored for a remote **on that same host**.

If nothing is configured for the host, the add fails saying exactly that, and
names where to fix it. It used to fail with git's own words for the same
situation — `could not read Username for 'https://…': No such device or
address` — which reads like a broken URL rather than a missing credential.

### BOS detects a framework you are already using

Leave **Workflow** on *Detect from the repository, else the default*, and
BrowserOS looks for the files a framework leaves in a repository it manages —
`openspec/config.yaml` (or `openspec/specs`, `openspec/changes`) for OpenSpec,
`_bmad` for BMAD, `.specify` for spec-kit — binds that one, and tells you which.
Imposing a default over a repository that already uses a framework would write
a second, unrelated spec tree beside the real one.

spec-kit in a repository is **spec-kit as GitHub ships it**: its own commands, its
`.specify/` folder and its scripts. Install it on a feature branch: Build Studio →
Workflows → GitHub Spec Kit → Setup. BOS's own spec-kit pipeline ("spec-kit · BOS") is
for BOS's specs and apps; you can still choose it for a repository in the method
picker.

OpenSpec can be used only in a repository registered here. Its command-line tool
finds its root by the nearest `openspec/` folder. Adding the repository creates
that folder, but `openspec/config.yaml` arrives when you install OpenSpec there on
a feature branch: Build Studio → Workflows → OpenSpec → Setup → **Install**.

**Choose the framework when you add the repository.** The framework decides which
folder holds the specs. BrowserOS will not switch a repository later to a framework
that keeps them in another folder: that framework's work would land outside what
BrowserOS reads. To switch, remove the repository and add it again with the other
framework chosen. **Forget** keeps its files.

A bare folder such as `docs/` or `specs/` counts only when no other framework's
folder is there too: two of them is a guess, so BrowserOS binds nothing and you
choose.

### A new repository always gets a first commit

An empty repository with no commits is not usable — git operations against an
unborn `HEAD` fail later in ways that look unrelated to the cause. BrowserOS
makes the first commit for you.

### Which URLs BrowserOS accepts

A repository you clone — and any remote you add or edit, here or by asking the
assistant — must be one of:

- `https://host/owner/repo`
- `ssh://user@host/owner/repo` or `git@host:owner/repo.git`

Anything else is refused before git runs, with the reason: a local path or
`file://` URL (it would read this machine's own files), `git://`, and git's
`ext::` form, which runs a command. **`http://`** is refused too unless you tick
**Allow http:// remotes** at the bottom of this page — for a self-hosted server
that does not speak https. Your code and credentials then cross the network
unencrypted, so leave it off unless you need it. Remotes you added before keep
working as they are.

A remote's **name** must start with a letter or digit and use only letters,
digits, `.`, `_` and `-`.

### If adding fails, nothing is left behind

A bad URL, an auth failure, an unreachable host — the add fails, says why, and
leaves no half-registered repository. You can correct the URL and try the same
name again immediately.

### Two things BOS refuses

Both put two BrowserOS stores over one working copy, which corrupts branch state
silently:

- **The same repository twice.** Matched by resolved path *and* by remote URL —
  `git@github.com:you/app.git` and `https://github.com/you/app` are the same
  repository spelled two ways.
- **A repository nested inside another** you have already added, in either
  direction.

---

## Where BrowserOS writes inside your project

**This matters most, because it is your source tree.**

**Specs go in a folder the workflow chooses** — `openspec/` for OpenSpec,
`specs/` (with `.specify/` beside it, at the root) for spec-kit, `docs/` for BMAD. Not a BrowserOS-specific folder, and
not scattered through your repository. That is deliberate: the framework's own
CLI must keep working on the same checkout, so if you run `openspec validate`
yourself, it finds what BOS wrote.

**Code goes wherever the code goes.** The folder above bounds the *spec store*,
not BrowserOS. Driving a spec pipeline over an application you cannot edit would
be pointless — when you ask BOS to implement something, it edits your source
like any other contributor.

**Everything lands on a feature branch.** Never on `main`, never on your default
branch — including in repositories BrowserOS created. Your repository may have
protected branches and conventions of its own, and work that arrives unbidden on
the default branch is not reviewable. You review and merge, as with any other
contributor.

*Everything* means everything, creating a folder included. Creating a folder used
to be exempt, which produced the worst of both worlds — a stray commit on your
default branch, and then a refusal the moment you tried to put anything in it.

**You do not create the branch yourself.** In Build Studio, just make the edit:
if no branch is active, BrowserOS asks you to name the work and starts one. The
branch is then created in **every repository the change touches** — BrowserOS's
source, and `user-specs`, the one marketplace the app lives in, or your project —
under the same name, so one piece of work is one branch everywhere. That is why there is no "new branch"
button on your repository: naming it is the only part that is yours, and there
is nothing to create by hand.

You can also pick or start one up front, from the **Active feature branch**
selector in the assistant chat.

**The one exception: moving an app between your marketplaces.** A move changes no
code, so it does not go through a branch: it commits directly to both
marketplaces' checked-out (default) branches, one commit each, and pushes a
marketplace only if it pushes automatically. See
[moving an app](../tutorials/marketplace.md#11-moving-an-app-to-another-of-your-marketplaces).

**Starting a branch works offline.** BrowserOS tries to refresh the base from
your remote first, so the branch starts from current work — but that is a
convenience, not a requirement. If the remote is unreachable, or a credential has
expired, the branch is cut from your local base and the reason is logged. Editing
a spec is a local operation and never depends on the network.

---

## Reading a row

| Badge | Means |
|---|---|
| `clean` | nothing uncommitted, nothing unpushed |
| `N uncommitted` | changed files not yet committed |
| `N unpushed` | commits **no remote has** |
| `local only` | the repository has **no remote at all** — you created it here and never added one. Its commits exist only on this BrowserOS; nothing is pending, there is just nowhere to push. Add a remote to back it up |
| `read-only` | `bos-system-specs`; BOS's own specs |
| `workflow not installed` | the pack it is bound to is missing (see below) |

Each row also carries **Pull** and **Push**, and a chevron that expands the
repository's **remotes** — each with its own Test / Pull / Push / Edit.

**A remote's URL never holds a password or token.** Adding or editing a remote
whose URL has one in it — `https://<token>@github.com/…`,
`https://user:password@gitlab.example.com/…` — is refused, because a URL is
saved in git's configuration and shown here and in the logs. Give the plain URL
and put the token in the remote's credential field: it is kept in the encrypted
token store and handed to git only while a command runs. An SSH address's user
(`git@github.com:…`) is not a credential and is fine.

**Pull and Push show you exactly what git did.** Pressing either opens a window
that lists every git command BrowserOS ran for it — `git fetch -- origin master`,
`git merge --ff-only origin/master`, `git push -- origin master` (the `--` keeps a
remote's name from ever being read as an option) — each with its
exit code and git's own output, word for word. It opens straight away and says
*Running git…* until git answers. If the request never got as far as git (the
connection dropped), the window says so and lists no commands. Close it to get
back to the page; if git needs a decision from you (adopting a remote, or
branches that have diverged), that question is waiting underneath.

Credentials never appear in it: BrowserOS's own credential plumbing is not part
of the commands shown, and a password or token in a URL is masked.

**What happened is shown on the row.** After Pull or Push — or any action on one
of its remotes — the result appears under the repository's name, whether or not
its remotes are expanded: *Already up to date*, *Fast-forwarded to origin/master*,
*Pushed to origin/master*, or the error in red. An error says what actually went
wrong, including when BrowserOS could not be reached or a push's automatic
recovery (fetch, rebase, push again) failed too.

**Choose how to resolve a conflict.** A conflicting Pull or push recovery
does not start an agent. **Prefer remote (theirs)** merges both histories,
preferring the remote only where Git can resolve the conflict that way.
**Use agent** opens a resolution session without making Pull wait for the
agent. Follow it in Build Studio, or use **Retry pull/push** to start again
after a failed or timed-out session. After resolving a rejected push, push
again to publish. Force push is separate and requires confirmation.

Git moves no files when local changes block integration. Commit them or move
untracked files to a backup outside the checkout, then retry. Push sends the
currently checked-out local branch to the configured remote branch, even if
their names differ. A force push still uses Git's lease check.

**Pulling BrowserOS's own source rebuilds BrowserOS.** BrowserOS runs a build
of its source, so new code that a Pull brings in is not running yet when git is
done. When that Pull changed the source, the window says *BrowserOS now
rebuilds to run it*, and BrowserOS rebuilds itself and restarts. That takes a
few minutes, and BrowserOS can't be reached until it finishes. When it's back,
the page reloads itself onto the new version. If the rebuild fails, the window
gives the reason and points to the Supervisor's page, `/__supervisor`, which
has the build log. Pulling any other repository never rebuilds anything.

**Pulling one of your marketplaces updates your installed apps at once.** Every
app you installed from it runs straight from it. So
when a Pull (or **Adopt remote content**) brings in a new version of one, it runs
right away — its plugin is reloaded and the agents it brings are updated, exactly
as when you sync a marketplace in the Marketplace app; nothing needs a restart.
The result line names the apps whose code was reloaded. If an app's new code
fails to load, the line turns red and names it — Settings → Hooks has the
details — and the rest of the Pull still stands. An agent you edited yourself is
not overwritten; the line says so, and you decide in Settings → Agents.

**Row-level Pull and Push act on `origin`.** Cloning registers the URL you gave
as `origin`, along with the branch the clone landed on — the remote's own
default — so a cloned repository always has one. A repository you created here
has no remote until you add one.

If a repository somehow has no `origin` and more than one remote, the row shows
no Pull or Push at all: there is no defensible default, and picking "the first
one" would quietly push somewhere you did not choose. Expand the remotes and use
the buttons on the one you want.

**"Unpushed" is counted against every remote, not against a tracking branch.** A
feature branch that has never been pushed has no upstream — reporting it as
"nothing to push" would be exactly wrong, because that is the work you would lose.
A repository with no remote at all shows `local only` instead of counting every
commit since it was created as "unpushed".

### A repository bound to a workflow you do not have

It still appears, carrying the reason. Its content is intact; BrowserOS simply
cannot interpret it until the method pack is installed. A repository that
silently vanished would read as data loss.

### A broken repository

If a repository's link no longer resolves — you moved or deleted the folder
outside BOS — it shows as **broken**, with the path it expected. It is listed
rather than hidden so the disappearance has an explanation, and you can clean it
up from here.

---

## Removing a repository

There is no single "remove" button, because it would silently be one of these:

- **Forget it** — BrowserOS stops tracking it. **The files stay on disk.**
- **Delete it** — the working copy is removed.

Both take BrowserOS's record of the repository's remotes with them, so adding it
back later starts clean rather than inheriting a stale `origin`. Your git
provider credentials are **not** touched — they live in
**Settings → Integrations → Git Providers** and are shared by every repository.

If the repository has commits no remote has, the dialog says how many before you
choose. **Delete only removes repositories BrowserOS created** for you; one you
already had elsewhere is reached by a link, and is not BOS's to delete — that is
always a forget.

`bos-system-specs`, `user-specs` and `bos-src` cannot be removed and
are offered no remove action at all. (Your marketplaces can — see
[Removing a marketplace](#removing-a-marketplace).) They are BrowserOS's own, and removing any
of them would break the running system. An action that always refuses is worse
than no action.

---

## What is *not* here

**Version control for BrowserOS itself** — previewing, promoting, pinning and
rolling back BOS versions — lives in **Settings → Versions**. It concerns which
build of BrowserOS you are running, not which repositories exist, and keeping
both on one page is what made the old one hard to read.

**Marketplaces you install from** are added and synced in the Marketplace app.
Nothing is authored in them: authoring happens in your own marketplaces, listed
here.

## Working in a registered repository

Registering a repository makes BrowserOS able to **work in it**, not merely to
read specs from it. Right-click the project in Build Studio → **New feature
branch…**, describe the change in the chat, and the developer sub-agent writes
code in that repository on a `prj/*` branch — then you merge it into that
repository's own default branch.

BrowserOS does not build, run or serve a registered repository, and it never
installs one. That means there is also no green light: nothing in the system can
tell you the work functions, so ask for the project's own test command and read
its output.

See [working on your own projects](../building-and-modifying/working-on-your-projects.md).

---

## Related

- [Working on your own projects](../building-and-modifying/working-on-your-projects.md) — register → branch → delegate → merge
- [Live version control](../versions/live-version-control.md) — the Versions tab
- [Build Studio](../building-and-modifying/) — authoring specs in these repositories
