import type { MendixDb } from '../db/MendixDb';

/**
 * Keeps one open {@link MendixDb} per browser session, in memory only.
 *
 * A session is identified by the `x-session-id` request header, which the
 * frontend generates and holds in memory. Nothing here touches disk: the
 * connection (and its credentials, inside the driver's pool) lives only for
 * the life of the process.
 */
export class SessionStore {
  private readonly sessions = new Map<string, MendixDb>();

  /** The database connected for a session, if any. */
  get(sessionId: string): MendixDb | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * Stores a session's database, closing the one it replaces so a reconnect
   * cannot leak the previous pool. Closing failures are ignored: the new
   * connection is already usable and the old pool is unreachable anyway.
   */
  async set(sessionId: string, db: MendixDb): Promise<void> {
    const previous = this.sessions.get(sessionId);
    this.sessions.set(sessionId, db);
    if (previous !== undefined && previous !== db) {
      await previous.close().catch(() => undefined);
    }
  }
}
