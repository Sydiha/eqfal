import { Pool } from 'pg';
import './calendar-dates';
import config from '../config';
import logger from '../shared/logger';

let pool: Pool | null = null;

if (config.databaseUrl) {
  pool = new Pool({
    connectionString: config.databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 2_000,
    // Every statement here reads thousands of rows at most. PostgreSQL overestimates the cost of the control queries and then spends more time compiling them (JIT) than running them.
    verify: (client, done) => { client.query('SET jit = off').then(() => done(), done); },
  });

  pool.on('error', (err) => {
    logger.error({ err }, 'Unexpected DB pool error');
  });
}

export default pool;
