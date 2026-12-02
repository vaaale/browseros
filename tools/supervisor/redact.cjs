// THE redaction of secrets in what BOS records (004-central-logging FR-005).
//
// One function for every writer of a log: the Supervisor's central store
// (log-store.mjs, which stores what BOS ships and its own lines), BOS's local
// file sink when it runs without a Supervisor (src/lib/logging/sinks/
// file-log-sink.ts), the git-ops log and the git transcript a Pull/Push shows
// (src/lib/gitops/). Self-contained — no imports — because the Supervisor
// never imports BOS source; BOS imports this file instead, so the rule is
// written once. CommonJS, so that one file is one module to every loader that
// reaches it — the Supervisor's ESM import, Next's bundle, and a test runner
// that also requires it.
//
// Two rules:
//  1. A key whose NAME marks it as a secret — secret, token, password,
//     passphrase, API key, authorization, cookie, credential, private/SSH key,
//     `pat` — at any depth: its string values become "[redacted]". A number or
//     a boolean is kept: `maxTokens: 4096` is a count, not a credential.
//  2. Any string, anywhere: the userinfo of a URL — `https://user:pass@host`,
//     `https://<token>@host`, `ssh://git@host` — becomes `***`.
//  3. Any string, anywhere, under any key: each of the literal VALUES the
//     caller names becomes "[redacted]" (FR-005a). Only BOS can name them —
//     the current values of its declared secret settings
//     (src/lib/config/secret-values.ts) — so BOS passes them before a record
//     leaves its process; the Supervisor's store, which cannot know them,
//     applies rules 1 and 2 only. A value shorter than MIN_LITERAL_LENGTH is
//     never replaced: it would match ordinary text ("true", a port, a word),
//     garbling records that have nothing to do with it — and every visible
//     "[redacted]" around common text would tell the reader what the secret
//     is. Eight is the shortest password NIST SP 800-63B accepts; API keys and
//     tokens are far longer.

const REDACTED = "[redacted]";

/** The shortest literal value rule 3 replaces (see above). */
const MIN_LITERAL_LENGTH = 8;

const SECRET_KEY = /secret|token|passw(?:or)?d|passphrase|api[-_]?key|authori[sz]ation|cookie|credential|private[-_]?key|ssh[-_]?key/i;

/** Does a key's name mark its value as a secret? */
function isSecretKey(name) {
  return SECRET_KEY.test(name) || /^pat$/i.test(name);
}

const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi;

/** Mask the userinfo of every URL in `text`: `https://alice:s3cret@host` →
 *  `https://***@host`.
 *  @param {string} text
 *  @returns {string} */
function redactUrlCredentials(text) {
  return text.replace(URL_USERINFO, "$1***@");
}

function isPlainObject(v) {
  if (v === null || typeof v !== "object") return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** One pattern matching any of `literals` long enough to replace, longest
 *  first — so a value that contains another is replaced whole — or null.
 *  @param {readonly string[]} literals
 *  @returns {RegExp | null} */
function literalPattern(literals) {
  const usable = [...new Set(literals.filter((l) => typeof l === "string" && l.length >= MIN_LITERAL_LENGTH))];
  if (usable.length === 0) return null;
  usable.sort((a, b) => b.length - a.length);
  return new RegExp(usable.map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
}

/** `value` with the rules applied — a copy; the input is not changed. Plain
 *  objects and arrays are walked; anything else (a Date, an Error, a Buffer)
 *  is kept as it is, as JSON would write it. A cycle is left in place, so the
 *  writer's own "unserializable" handling still sees it.
 *  @template T
 *  @param {T} value
 *  @param {readonly string[]} [literals] rule 3's values: replaced wherever
 *    they appear in a string. Never written anywhere by this function.
 *  @returns {T} */
function redactSecrets(value, literals = []) {
  return /** @type {T} */ (walk(value, false, new WeakSet(), literalPattern(literals)));
}

function walk(v, secret, ancestors, literals) {
  if (typeof v === "string") {
    if (secret) return REDACTED;
    const text = redactUrlCredentials(v);
    return literals ? text.replace(literals, REDACTED) : text;
  }
  if (Array.isArray(v) || isPlainObject(v)) {
    if (ancestors.has(v)) return v;
    ancestors.add(v);
    let out;
    if (Array.isArray(v)) out = v.map((x) => walk(x, secret, ancestors, literals));
    else {
      out = {};
      // defineProperty, not assignment: a record parsed from a request can
      // carry a "__proto__" key, which assignment would turn into a prototype.
      for (const [k, x] of Object.entries(v)) {
        Object.defineProperty(out, k, { value: walk(x, secret || isSecretKey(k), ancestors, literals), enumerable: true, writable: true, configurable: true });
      }
    }
    ancestors.delete(v);
    return out;
  }
  return v;
}

/** The strings rule 1 would replace in `value` — every string under a key
 *  whose name marks it as a secret, at any depth (the flag passes down, as it
 *  does in `redactSecrets`) — plus those under a key named in `alsoKeys`, for
 *  a store whose secrets sit under a plain name (an SSH key's `keyData`, an
 *  OpenCode `key`). How BOS turns a store of secrets into rule 3's values
 *  (src/lib/config/secret-values.ts): the rule that decides a value is a secret
 *  by its name is this file's, once.
 *  @param {unknown} value
 *  @param {readonly string[]} [alsoKeys]
 *  @returns {string[]} */
function secretStrings(value, alsoKeys = []) {
  const also = new Set(alsoKeys);
  const out = [];
  const seen = new WeakSet();
  const visit = (v, secret) => {
    if (typeof v === "string") {
      if (secret && v) out.push(v);
      return;
    }
    if (v === null || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) for (const x of v) visit(x, secret);
    else for (const [k, x] of Object.entries(v)) visit(x, secret || isSecretKey(k) || also.has(k));
  };
  visit(value, false);
  return out;
}

module.exports = { REDACTED, MIN_LITERAL_LENGTH, isSecretKey, redactUrlCredentials, redactSecrets, secretStrings };
