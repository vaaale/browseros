# Settings → AI Provider

This tab configures the model that powers the assistant. Without it, the assistant
can't respond.

---

## Fields

- **Provider** — one of:
  - **Anthropic** — Claude models (default model `claude-sonnet-4-6`).
  - **OpenAI** — GPT models.
  - **OpenAI Codex** — OpenAI's Codex models.
  - **Local (OpenAI‑compatible)** — any local/self‑hosted server that speaks the
    OpenAI API (e.g. LM Studio, Ollama‑compatible front ends). Usually needs **no
    API key**.
  - **OpenAI Responses API** — a server (or OpenAI itself) that speaks OpenAI's
    newer Responses API.
- **Model** — the model id to use.
- **Base URL** — override the provider's API endpoint (required for local servers,
  e.g. `http://localhost:1234/v1`).
- **API key** — your key. **Never shown back in plaintext** — the field only
  indicates whether a key is set.
- **Max output tokens** — the largest response the model may produce.
- **Context window (max input tokens)** — how much input the model accepts.
- **Continue a cut-off reply** — when a reply is cut off mid‑answer, BOS asks the
  model to carry on from where it stopped, up to this many times, and you see one
  complete reply. That covers both ways a reply gets cut: it **reached the output
  limit**, or its **connection dropped mid‑answer** without the server saying it
  had finished — the usual way a local or self‑hosted server stalls, runs out of
  memory, or times out. (A connection that drops before any answer was written has
  nothing to carry on from, so it is still reported as cut off.)
  **0** turns it off. Left blank, BOS uses the default
  shown in the field: **3**, or **never** for OpenAI's own API, which cannot
  continue a reply. If your server ignores the request and starts the answer over
  (you would see the start repeated), set it to 0.

Use **Test connection** to verify your settings work.

---

## Reasoning effort

The **Reasoning** section sets how hard the model thinks before it answers.
Four levels:

- **None** — no extended reasoning is asked for. This is what BOS has always
  sent, and the default if you never touch the setting.
- **Low** / **Medium** / **High** — progressively more thorough reasoning. A
  higher level usually means a better answer on hard problems, a longer wait,
  and more tokens spent.

This is the **default for every conversation**. Each conversation can override
it from the **brain button** in its message box's controls row, beside the
paperclip, the mic and the speaker — in the Assistant, in Build Studio, and in
any other window with a chat. Click it for a menu of the four levels plus
**Use default**, which names the current default in brackets and stores no
override, so a conversation on "Use default" follows the setting here whenever
you change it. The button lights up while the conversation is actually asking
for reasoning, so you can see at a glance which mode you are in. Changing the
default does **not** disturb conversations that have an override of their own.

What BOS actually sends depends on the provider, and you do not have to know
which: Anthropic is asked for extended thinking at that effort, OpenAI and
OpenAI‑compatible servers get `reasoning_effort`, and the Responses API gets
its own `reasoning` field.

Two things worth knowing:

- **Anthropic does not accept Temperature, Top P or Top K while reasoning is
  on** — the request would be refused. BOS leaves them out of those requests
  instead, and says so in the Reasoning section and on the run's record.
- **A server that does not take the parameter will refuse the request.**
  **Test connection** names that case specifically: it asks once with your
  level and, if that fails, once without, so it can tell you the reasoning
  parameter is the problem rather than leaving you with the server's own
  wording. Set the level back to **None** for such a server.

A provider with no reasoning control at all shows "not applicable" instead of
the dropdown, and the brain button in the chat is greyed out with the same
wording. The level you picked is kept either way, and applies again if you
switch back.

---

## Token counting

When a conversation grows long, BOS compacts it so it keeps fitting the model.
To decide when, it has to know how big a request is. Estimating from its length
(about 4 characters per token) is close for ordinary text but runs low for tool
results full of JSON — sometimes by almost half — and a request that is bigger
than BOS thought is refused by the model.

So BOS asks the provider to **count** the request, using the provider's own
standard counting endpoint — `POST /v1/responses/input_tokens` for OpenAI and
OpenAI‑compatible servers, `POST /v1/messages/count_tokens` for Anthropic.
llama.cpp serves both. The count includes images, tools and the chat template.
Counting runs only once a conversation is long enough to matter; short chats are
never counted.

The **Token counting** section has one setting:

- **Auto** (the default) — count if the endpoint can. If it answers that it
  cannot (404), BOS estimates instead, as it always did, and says so beside the
  heading.
- **On** — always count. A request that cannot be counted fails its turn with an
  error saying why, rather than being estimated.
- **Off** — never ask; always estimate.

**Test connection** also checks counting and shows the result beside
**Token counting**: *supported* (with how many tokens a small probe request
came to), *not supported by this endpoint — estimating*, or *failed* with the
reason.

If a request cannot be counted while counting is in use — the server is down,
or answered with an error — the turn stops with an error card naming the
server, the endpoint and the cause. **Retry** asks again.

---

## Embeddings

An **embeddings model** turns text into numbers, so that passages that *mean*
something similar can be found even when they share no words. BOS uses it for:

- **memory search** — the assistant finds the memories most related to what you
  ask, not only the ones with the same words. Without embeddings it still
  searches, by keywords, recency and importance;
- **items that declare it** — an item whose plugin says it uses embeddings (for
  example Role Play, to recall old passages of a story) sends its texts to the
  same model. You are told so when you install it, and Settings → Apps shows it.

The **Embeddings** section has its own fields; each one left blank uses the
provider's value above, except the model:

- **Base URL** — where the embeddings endpoint is. Blank: the provider's Base URL.
  An Anthropic provider has no embeddings endpoint, so with Anthropic you need to
  point this at an OpenAI‑compatible server.
- **API key** — blank: the provider's key. Never shown back.
- **Model** — the embeddings model id. **Required**: blank turns embeddings off.

**Test connection** also tries the embeddings endpoint and shows the result
beside **Embeddings** — when it fails, with the server's own reason (for
example a wrong key), not a guess.

On a server that keeps **one** model loaded at a time, an embeddings request
makes it swap the embeddings model in, and a reply that is being written at that
moment stops. Serving the embeddings model from a separate server avoids that.

---

## Reasoning ("thinking") models

If you use a reasoning model (DeepSeek/Qwen‑style) that "thinks" before answering:

- **Set Max output tokens generously.** These models spend output tokens on hidden
  reasoning *before* the final answer. If the limit runs out while the model is
  still thinking, the reply ends with an error saying so ("cut off at the output
  budget … inside the model's reasoning") — raise the limit. If it runs out while
  the model is writing its answer, BOS continues the answer automatically (see
  **Continue a cut-off reply** above).
- BOS surfaces the reasoning stream as a **thinking** card in the chat, so you can
  watch it reason and still get the final answer.

Every request BOS sends to the model is **streamed**, whichever provider you use —
so long answers are never cut off by a timeout while the model is still writing.
If the server drops the stream mid‑answer anyway, BOS carries the answer on from
where it stopped (see **Continue a cut-off reply** above) instead of losing it.
For local OpenAI‑compatible servers BOS uses the **Chat Completions** API (pick
**OpenAI Responses API** for a server that speaks that instead), and surfaces
separate reasoning output as "thinking." A server that does not stream at all is
reported as such ("this server answered without streaming") rather than appearing
to give empty answers.

---

## Where it's stored

The provider configuration (including the key) is stored on the host and **masked**
in BOS's own APIs — the key is never echoed back to the browser. You can change any
of this at any time; changes take effect on your next message (no restart).
