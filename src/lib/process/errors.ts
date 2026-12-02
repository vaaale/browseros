import type { ErrorRecord } from "./protocol";

/** The helper itself failed — it could not start, or it died while running
 *  the command. A STRING code on purpose: every caller already reads a string
 *  code as "the process could not be run", never as an exit status (design
 *  §3.5). */
export class ProcessHelperError extends Error {
  readonly code = "ERR_PROCESS_HELPER";
  readonly stdout = "";
  readonly stderr = "";
  readonly killed = false;
  readonly signal = null;
  readonly cmd: string;
  constructor(message: string, cmd: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ProcessHelperError";
    this.cmd = cmd;
  }
}

const CTORS = { Error, RangeError, TypeError } as const;

/** Rebuild an error the helper recorded: created HERE, so its stack shows the
 *  caller, with every property the helper's Node set on it (design §3.4). */
export function fromRecord(record: ErrorRecord): Error {
  const err = new CTORS[record.ctor](record.message);
  Object.assign(err, record.props);
  return err;
}
