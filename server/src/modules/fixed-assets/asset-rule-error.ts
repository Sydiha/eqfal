/** A fixed-asset accounting rule refused the request. The code is stable: the screens translate it, and `details` carries what the user needs to continue. */
export class AssetRuleError extends Error {
  constructor(readonly status: 400 | 409, readonly code: string, message: string, readonly details?: Record<string, unknown>) { super(message); }
}
