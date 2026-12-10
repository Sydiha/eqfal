import pino from 'pino';
import config from '../config';

/** Database driver fields that can carry row values (e.g. `Key (email)=(a@b.c) already exists`) or SQL; never written to logs (AUD-10). */
const SENSITIVE_ERROR_FIELDS = ['detail', 'where', 'hint', 'internalQuery', 'internalPosition', 'parameters', 'query', 'values'];

export function safeErrorSerializer(err: unknown): Record<string, unknown> {
  const out = { ...(pino.stdSerializers.err(err as Error) as unknown as Record<string, unknown>) };
  for (const field of SENSITIVE_ERROR_FIELDS) delete out[field];
  return out;
}

export const LOG_REDACT_PATHS = ['password', '*.password', 'token', '*.token', 'authorization', '*.authorization', 'cookie', '*.cookie', 'req.headers.authorization', 'req.headers.cookie'];

const base = { serializers: { err: safeErrorSerializer }, redact: { paths: LOG_REDACT_PATHS, censor: '[redacted]' } };

const logger = pino(
  config.env === 'test'
    ? { ...base, level: 'silent' }
    : config.env === 'development'
    ? {
        ...base,
        level: config.logLevel,
        transport: { target: 'pino-pretty', options: { colorize: true } },
      }
    : { ...base, level: config.logLevel },
);

export default logger;
