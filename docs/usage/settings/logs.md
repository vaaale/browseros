# Logs

Everything BrowserOS does — in your browser, on the server, and in the Supervisor —
is collected into **one time-ordered timeline**. `frontend`, `backend` and
`supervisor` are *filters over that one timeline*, not separate log files.

You can read it in two places, and both show the **same record card** when you
open a row:

- **Settings → Logs** — the full timeline, with filters and a session picker.
- **The Log button in the top toolbar** — the most recent activity, at a glance,
  without leaving what you were doing.

---

## Reading a record: open the row

Every row in both views is a **one-line summary**. Click it (or Tab to it and
press **Enter** or **Space**) and it expands **in place** into a card showing the
complete record:

| | |
|---|---|
| **Message** | The full message, wrapped — never cut off. |
| **Error** | The error's message *and* its **complete stack trace**, in a scrollable pane. |
| **Stream** | `frontend`, `backend` or `supervisor`. |
| **Component** | Which part of BOS wrote the record. |
| **Branch · Version** | The feature branch and version the record came from. |
| **Session · Conv** | The browser session and, for assistant activity, the conversation. |
| **Data** | Any structured payload, pretty-printed. |
| **Build log** | The path of a captured build log, when the record refers to one. |

A field is shown only when the record actually has it — nothing appears as an
empty row. Very long stack traces and payloads get their own scrollbar, so one
big record can never stretch the panel.

**Several rows can be open at once.** Opening one never closes another, so you
can put two records side by side — the error and the line that preceded it, for
example. A row you have opened **stays open** while the list refreshes every few
seconds, even as newer records arrive above it.

The chevron on the right of each row points down when the row is open.

### Copying a record

- **Copy JSON**, at the bottom of the open card, copies the whole record as
  pretty-printed JSON.
- **Right-click a row** → **Copy** does exactly the same thing without opening it.

---

## Settings → Logs

Above the timeline:

- **Session** — the whole system, or one browser session's timeline.
- **Stream** and **Minimum level** — narrow to `frontend`/`backend`/`supervisor`,
  or to `warn`+ / `error` only.
- **component…** and **conversation…** — type to filter; both suggest values seen
  so far and apply instantly.
- **Refresh** / **auto** — reload now, or let the timeline follow along by itself.

Below it, the logging settings themselves: the minimum **level** that gets
recorded, **retention** in days, a **max size**, whether **frontend** activity is
captured at all, and whether full chat/tool **payloads** are logged.

## The toolbar Log button

The **Log** button in the top toolbar opens the recent timeline across all
streams. **errors only** narrows it to failures, and the button itself carries a
red badge counting errors from the last 15 minutes — closing the popover clears
it. Press **Escape** or click **Close** to dismiss it.
