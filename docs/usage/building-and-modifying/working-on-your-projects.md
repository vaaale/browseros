# Working on your own projects

BrowserOS can work in **your** repositories, not just its own — a game, a backend service, a data pipeline, a script, anything you keep in git.

A repository you register is called a **project**. BrowserOS *drives* it but does not *host* it: it writes code in it, commits, and merges — and it never builds, runs, serves or installs it. How your project runs is your project's business.

> **The one thing to know up front.** BrowserOS gives you no green light for a project. There is no build, no health check and no preview, so nothing in the system can tell you your project works. The assistant is instructed to run your project's own build and test commands and report what they actually said — and you should read that, not a reassuring summary.

---

## Register it

**Settings → Repositories → Add.** Either clone from a URL or point BrowserOS at a repository you already have. If you clone from GitHub or GitLab, BrowserOS records the credential at the same time, so pushing later just works — you should never have to paste a token into the chat.

Nothing about this moves your files. A repository you already had stays where it is.

---

## Start a branch on it

Open **Build Studio**, right-click your project in the left tree, and choose **New feature branch…**.

Name it in plain kebab-case (`playable-core`); BrowserOS creates **`prj/playable-core`** in *your* repository. The `prj/` prefix is what keeps your work separate from BrowserOS's own `bos/` branches — they are different repositories and must never be confused.

You can also just ask the assistant to work on the project, and it will ask you to confirm a branch name first.

Once a branch is active, Build Studio shows it at the top of the tree with the project it belongs to, so you can always see where your edits are going.

---

## Ask for the work

Describe what you want in the chat, as usual. The developer sub-agent works **inside your repository**, on that branch:

- it sees your whole repository — source at the root, and your spec folder (if you keep one) as one directory among it
- it builds and tests with **your** toolchain, read from your own `package.json` / `Makefile` / `README`
- it cannot reach BrowserOS's own source from there, and nothing it writes affects the running system

When it finishes, it reports the commits it made and the branch they are on. It will not offer to "promote" anything — there is nothing to promote, because BrowserOS is not running your project.

---

## Check it yourself

Ask the assistant to run your project's checks and show you the output. Because there is no build gate, this is the only evidence there is:

> "Run `npm test` in the project and show me the full output."

A report that says the work is done is not the same as a command that exited zero.

---

## Finish it

Merging the branch merges it into **your project's own default branch** — whatever your remote calls default — pushes it if you have a remote configured, and removes the branch and its worktree.

You are told which of three things happened:

| | |
|---|---|
| **pushed** | it is on your remote |
| **no remote configured** | merged locally only; nothing was pushed, and that is said plainly rather than reported as success |
| **push failed** | with the reason |

If the branch conflicts with your default branch, the merge stops and says so, and your branch is left intact. Nothing is deleted because it conflicted.

BrowserOS's own version is not touched by any of this. Its base branch is not advanced, and it is not rebuilt.

---

## Discarding

Discarding a project branch removes that branch and its worktree from your repository and nothing else. Committed work on other branches is untouched, and BrowserOS is untouched.

---

## What BrowserOS will not do

- **Build, run or serve your project.** There is no preview and no port. Use your own tooling.
- **Install it.** A project is not a marketplace app; nothing about it is installed into BrowserOS.
- **Touch your working copy.** Work happens in a separate worktree. Uncommitted changes you have in your own checkout stay yours, and a merge never sweeps them into a commit.
- **Guess your default branch.** It uses what your repository actually says.

---

## Related

- [Settings → Repositories](../settings/repositories.md) — registering, forgetting and deleting
- [Modifying BrowserOS itself](modifying-bos.md) — the `bos/` side, with previews and promotion
- [Building apps](building-apps.md) — marketplace items that *do* run inside BrowserOS
