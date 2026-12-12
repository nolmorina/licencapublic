/**
 * Every schema change, applied once each in order of `id` (a zero-padded number, then a name).
 * Never edit a migration that has been applied anywhere: add a new one. The database holds staff data only
 * (licence holders have no accounts), so there is one list.
 */
import { STAFF_MIGRATIONS } from "./staff";

export interface Migration {
  id: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [...STAFF_MIGRATIONS].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
