import { types } from 'pg';

/**
 * PostgreSQL DATE is a calendar day with no time and no zone. node-pg turns it into a JS Date at local midnight, so
 * `toISOString()` (and JSON) moves it one day back whenever the server runs east of UTC, e.g. in Asia/Riyadh.
 * Keep the day as the text PostgreSQL returned ('YYYY-MM-DD'); timestamps are not affected.
 */
types.setTypeParser(types.builtins.DATE, (value: string) => value);
