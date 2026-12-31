import { gzip } from 'zlib';
import type { NextFunction, Request, Response } from 'express';

const MIN_BYTES = 32 * 1024;

/** G-23: a list of thousands of records is megabytes of repetitive JSON. Large JSON answers are sent as gzip to a client that accepts it; everything else is unchanged. */
export function compressLargeJson(req: Request, res: Response, next: NextFunction) {
  const send = res.send.bind(res);
  res.send = (body?: unknown) => {
    if (typeof body !== 'string' || body.length < MIN_BYTES || req.method === 'HEAD' || res.get('Content-Encoding') || !String(res.get('Content-Type')).startsWith('application/json') || !req.acceptsEncodings('gzip')) return send(body);
    gzip(body, { level: 5 }, (error, packed) => {
      if (res.headersSent || res.destroyed) return;
      if (error) { send(body); return; }
      res.vary('Accept-Encoding');
      res.set('Content-Encoding', 'gzip');
      send(packed);
    });
    return res;
  };
  next();
}
