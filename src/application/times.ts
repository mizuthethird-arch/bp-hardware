const SECOND = 1000;
const HOUR = 60 * 60 * SECOND;

/** A bridge that has not called for this long counts as offline. */
export const BRIDGE_SILENT_MS = 60 * SECOND;
/** A job given to a bridge comes back after this time without an ack. */
export const LEASE_MS = 60 * SECOND;
export const FIRST_RETRIES_MS = 2 * SECOND;
export const LATER_RETRIES_MS = 15 * SECOND;
/** An older job no longer prints: the kitchen has served that order. */
export const JOB_LIFE_MS = 2 * HOUR;
export const JOB_KEPT_MS = 7 * 24 * HOUR;
/** A forgotten line leaves the kitchen screens after this time. */
export const KITCHEN_LINE_LIFE_MS = 12 * HOUR;
/** How long a ticket marked ready can be brought back. */
export const RECENT_MS = HOUR / 2;

export const before = (date: Date, ms: number) => new Date(date.getTime() - ms);
export const after = (date: Date, ms: number) => new Date(date.getTime() + ms);
