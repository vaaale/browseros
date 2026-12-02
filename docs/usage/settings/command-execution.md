# Command Execution

**Settings → Command Execution** lets the assistant (and its sub-agents) run shell
commands, Python, and Node in a **sandbox** — needed for skills that generate
files (e.g. building a PowerPoint with the `pptx` skill). It's **off by default**.

## Options

- **Enabled** — master switch. Off by default.
- **Backend**
  - **Docker (recommended)** — each conversation + agent runs in its own
    isolated container (non-root, no network by default), created on first use and
    removed once no command has run in it for 15 minutes. A long command is
    never cut short by this — only the timeouts below end a running command.
  - **Local** — runs directly on the host. Only sensible if BOS itself runs inside
    a container.
- **Docker image** — the image used for the sandbox. Default
  `browseros/run-command:latest`, which bundles Python (+ `python-pptx`,
  `markitdown`, `ipython`), Node (+ `pptxgenjs`), LibreOffice, and poppler. The
  `markitdown` install carries a plugin that fixes PDF text extraction — without
  it, converting a PDF that contains a table runs the words of its prose pages
  together, and a PDF's section titles come out as plain lines rather than
  Markdown headings. If you point this at a **custom image**, build it from the default
  one (or install that plugin too), or document conversion will regress. Build
  the default once with:
  ```
  docker build -t browseros/run-command:latest docker/run-command
  ```
  BOS never downloads the default image. Until you build it, commands fail with
  a message that gives this build command. (Downloading it would fetch whatever
  someone else published under that name.) A custom image is downloaded the
  usual way if it isn't present.
- **Workspace (VFS path)** — the folder mounted as the sandbox's working directory
  (default `/workspace`). **Files the assistant creates here — and command outputs
  — show up in your Files app**, so you can open the results. Only this folder is
  visible to the sandbox.
- **Extra bind mounts** — optional additional host folders (`/path:ro` or
  `/path:rw`, one per line). Leave empty unless you need to share a specific
  directory. Never mount secrets read‑write.
- **Container network** — allow the sandbox network access. Off by default (so
  `pip`/`npm` installs need it on; the default image already has common tools).
- **Idle timeout (seconds)** — kill a command that produces no output for this long
  (default 120).
- **Max timeout (seconds)** — hard cap on a single command (default 600).

## Notes

- Installed packages persist for the life of the conversation's container, not
  across restarts or 15 idle minutes.
- Because it can run arbitrary code, keep it disabled unless you trust the
  assistant to run commands in this environment.
