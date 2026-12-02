import { randomBytes, createHash, timingSafeEqual } from "crypto";

/** The one-time token that first-run setup requires.
 *
 *  `POST /setup` is unauthenticated by nature — there is no user yet to sign
 *  in as — so on a deployment reachable from the internet, whoever reached it
 *  first would become the admin. The token closes that window: it exists only
 *  in this process's memory and in the Bastion's own log, which only the
 *  operator can read, and the setup page asks for it. It is minted when setup
 *  is found open (at start, or later if the users file is removed) and
 *  discarded once setup has created the users file. */
export class SetupToken {
  private value: string | null = null;

  constructor(private readonly publicUrl: string) {}

  /** Mint the token if there is none yet, and print where to use it. */
  issue(): void {
    if (this.value) return;
    this.value = randomBytes(32).toString("base64url");
    console.log(
      `[bastion] First-run setup is open. Set the admin password at ${this.publicUrl.replace(/\/+$/, "")}/app/setup?token=${this.value}` +
      " — the setup page refuses anyone without this token.",
    );
  }

  /** Constant-time comparison against the current token. */
  matches(candidate: unknown): boolean {
    if (!this.value || typeof candidate !== "string" || !candidate) return false;
    const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
    return timingSafeEqual(digest(candidate), digest(this.value));
  }

  discard(): void {
    this.value = null;
  }
}
