// Whether this BOS runs in a user container the bastion spawned — the one
// deployment where requests arrive through Bastion's proxy (which asserts the
// x-bos-auth-scope / x-bos-username claims) and where the container itself is
// the run_command sandbox. The rule is the Bastion ↔ container contract's, and
// is written once in bastion/src/gateway-contract.cjs, which BOS's Supervisor
// reads too (tests/services/behind-bastion.test.ts).
import { behindBastion as behindBastionIn } from "../../../bastion/src/gateway-contract.cjs";

/** True when this BOS runs in a user container the bastion spawned. */
export function behindBastion(): boolean {
  return behindBastionIn(process.env);
}
