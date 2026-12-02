import type { AuthProvider } from "./auth/index";
import { endAllSessions } from "./sessions";

/** Stopping a user's container — lifecycle's stopInstance in production. */
export interface InstanceControl {
  stop(username: string, reason: string): Promise<void>;
}

/** The changes to a user that must end what they hold, in one place, so the
 *  admin portal and the account page cannot disagree about it:
 *
 *  - deleting a user ends every session they have and stops their instance;
 *  - a new password ends every session the user has (whoever set it);
 *  - the admin flag ends nothing: sessions re-read it from the user store on
 *    every request (sessions.ts), so the change is in force on the next one.
 */
export interface UserAdmin {
  deleteUser(username: string, by: string): Promise<void>;
  setPassword(username: string, password: string): Promise<void>;
  setAdmin(username: string, isAdmin: boolean): Promise<void>;
}

export function createUserAdmin(provider: AuthProvider, instances: InstanceControl): UserAdmin {
  return {
    async deleteUser(username, by) {
      await provider.deleteUser(username);
      endAllSessions(username);
      await instances.stop(username, `user deleted by ${by}`);
    },
    async setPassword(username, password) {
      await provider.updatePassword(username, password);
      endAllSessions(username);
    },
    async setAdmin(username, isAdmin) {
      await provider.setAdmin(username, isAdmin);
    },
  };
}
