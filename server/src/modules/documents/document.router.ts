import express, { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import path from 'path';
import pool from '../../db/pool';
import config from '../../config';
import { getStorage } from '../../storage/storage.factory';
import { readVerified } from '../../storage/integrity';
import {
  getAuthenticatedContext,
  requireActiveCompany,
  requireAuth,
  requireCapability,
} from '../auth/auth.middleware';
import { allowSameOriginPreview } from '../../shared/security-headers';
import { requireSameOrigin } from '../auth/origin.middleware';
import { AuthSessionContext } from '../auth/session.service';
import { DOCUMENT_BUCKETS, DOCUMENT_STATUSES, DOCUMENT_TYPES, DocumentRepository } from './document.repository';
import { listChoice, listDate, listSearch, listUuid, listUuidOrNone, parseListPage } from '../../shared/list-page';
import { DocumentDeleteBlockedError, DocumentNotFoundError, DocumentReviewConflictError, DocumentService } from './document.service';
import { DocumentIntakeUpdate, DocumentReviewDecision, DocumentType, isValidDocumentDate, isValidDocumentTotalAmount } from './document.types';
import { AccountingPeriodClosedError } from '../monthly-close/accounting-period.guard';
import crypto from 'crypto';
import { readExpectedRevision, StaleRevisionError } from '../../shared/revision';
import { extractInvoiceSuggestions } from './document-extraction';
import { DocumentChangeReasonRequiredError, DocumentFileReplaceError, MAX_CHANGE_REASON, findDuplicateMatches } from './document-lifecycle';

export const documentRouter = Router();

const VIEW_CAPABILITY = 'document.view';
const UPLOAD_CAPABILITY = 'document.upload';
const EDIT_CAPABILITY = 'document.edit';
const SUBMIT_CAPABILITY = 'document.submit';
const REVIEW_CAPABILITY = 'document.review';
const APPROVE_CAPABILITY = 'document.approve';
const DELETE_CAPABILITY = 'document.delete';
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
const MIME_EXTENSIONS: Record<string, Set<string>> = {
  'application/pdf': new Set(['.pdf']),
  'image/jpeg': new Set(['.jpg', '.jpeg']),
  'image/png': new Set(['.png']),
  'image/webp': new Set(['.webp']),
};

const storage = getStorage('documents', config.documentStorageDir);
const rawParser = express.raw({ type: () => true, limit: MAX_FILE_SIZE });

type ActiveAuthContext = AuthSessionContext & { activeCompanyId: string };

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void>,
): RequestHandler {
  return (req, res, next) => void handler(req, res, next).catch(next);
}

const parseUploadBody: RequestHandler = (req, res, next) => {
  rawParser(req, res, (err) => {
    if (!err) {
      next();
      return;
    }
    if ((err as { type?: string }).type === 'entity.too.large') {
      res.status(413).json({ error: 'Document is too large' });
      return;
    }
    next(err);
  });
};

function activeContext(req: Request, res: Response): ActiveAuthContext | null {
  const context = getAuthenticatedContext(req);
  if (!context?.activeCompanyId) {
    res.status(403).json({ error: 'No active company', code: 'NO_ACTIVE_COMPANY' });
    return null;
  }
  return context as ActiveAuthContext;
}

function repositoryOr503(res: Response): DocumentRepository | null {
  if (!pool) {
    res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
    return null;
  }
  return new DocumentRepository(pool);
}

function serviceOr503(res: Response): DocumentService | null {
  if (!pool) {
    res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
    return null;
  }
  return new DocumentService(pool, storage);
}

function decodeFilename(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const decoded = decodeURIComponent(value).trim();
    if (!decoded || decoded.length > 255 || decoded.includes('\0')) return null;
    return decoded;
  } catch {
    return null;
  }
}

function matchesMagic(mimeType: string, data: Buffer): boolean {
  if (mimeType === 'application/pdf') return data.subarray(0, 5).toString('ascii') === '%PDF-';
  if (mimeType === 'image/jpeg') return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (mimeType === 'image/png') {
    return data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
  }
  if (mimeType === 'image/webp') {
    return data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

function isValidUpload(filename: string, mimeType: string, data: Buffer): boolean {
  if (!ALLOWED_MIME_TYPES.has(mimeType) || data.length === 0 || data.length > MAX_FILE_SIZE) return false;
  const extension = path.extname(filename).toLowerCase();
  if (!MIME_EXTENSIONS[mimeType]?.has(extension)) return false;
  return matchesMagic(mimeType, data);
}

/** Advisory only: a failed lookup must never fail the request that triggered it. */
async function duplicateWarnings(document: { id: string; company_id: string; sha256: string; counterparty_id: string | null; counterparty_name: string | null; reference_number: string | null }) {
  try {
    return (await findDuplicateMatches(pool!, document.company_id, { documentId: document.id, sha256: document.sha256, counterparty_id: document.counterparty_id, counterparty_name: document.counterparty_name, reference_number: document.reference_number })) ?? [];
  } catch {
    return [];
  }
}

function parseChangeReason(value: unknown): string | null | false {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return false;
  const reason = value.trim();
  return reason.length > MAX_CHANGE_REASON ? false : reason || null;
}

const INTAKE_FIELDS = ['document_type', 'counterparty_id', 'counterparty_name', 'document_date', 'reference_number', 'total_amount', 'intake_note'] as const;

function parseIntake(value: unknown): DocumentIntakeUpdate | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).length === 0 || Object.keys(body).some((key) => !INTAKE_FIELDS.includes(key as typeof INTAKE_FIELDS[number]))) return null;
  const result: DocumentIntakeUpdate = {};
  const types: DocumentType[] = ['purchase', 'expense', 'sale', 'other'];
  if ('document_type' in body) {
    if (body.document_type !== null && (typeof body.document_type !== 'string' || !types.includes(body.document_type as DocumentType))) return null;
    result.document_type = body.document_type as DocumentType | null;
  }
  if ('counterparty_id' in body) {
    if (body.counterparty_id !== null && (typeof body.counterparty_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.counterparty_id))) return null;
    result.counterparty_id = body.counterparty_id as string | null;
  }
  for (const [field, max] of [['counterparty_name', 200], ['reference_number', 100], ['intake_note', 500]] as const) {
    if (field in body) {
      if (body[field] !== null && (typeof body[field] !== 'string' || body[field].length > max)) return null;
      result[field] = body[field] as string | null;
    }
  }
  if ('document_date' in body) {
    const date = body.document_date;
    if (date !== null && !isValidDocumentDate(date)) return null;
    result.document_date = date as string | null;
  }
  if ('total_amount' in body) {
    const amount = body.total_amount;
    if (amount !== null && (typeof amount !== 'number' || !isValidDocumentTotalAmount(amount))) return null;
    result.total_amount = amount as number | null;
  }
  return result;
}

documentRouter.get(
  '/documents',
  requireAuth,
  requireActiveCompany,
  requireCapability(VIEW_CAPABILITY),
  asyncRoute(async (req, res) => {
    const context = activeContext(req, res);
    if (!context) return;
    const repository = repositoryOr503(res);
    if (!repository) return;
    const page = parseListPage(req.query);
    if (page) {
      const filters = {
        search: listSearch(req.query), bucket: listChoice(req.query, 'bucket', DOCUMENT_BUCKETS), status: listChoice(req.query, 'status', DOCUMENT_STATUSES), type: listChoice(req.query, 'type', DOCUMENT_TYPES),
        counterparty: listUuidOrNone(req.query, 'counterparty'), from: listDate(req.query, 'from'), to: listDate(req.query, 'to'), id: listUuid(req.query, 'id'),
      };
      const [result, parties] = await Promise.all([repository.findPage(context.activeCompanyId, page, filters), repository.findCounterpartiesByCompany(context.activeCompanyId)]);
      res.status(200).json({ ...result, counterparties: parties });
      return;
    }
    const [documents, counterparties] = await Promise.all([
      repository.findByCompany(context.activeCompanyId),
      repository.findCounterpartiesByCompany(context.activeCompanyId),
    ]);
    res.status(200).json({ documents, counterparties });
  }),
);

documentRouter.post(
  '/documents',
  requireSameOrigin,
  requireAuth,
  requireActiveCompany,
  requireCapability(UPLOAD_CAPABILITY),
  parseUploadBody,
  asyncRoute(async (req, res) => {
    const context = activeContext(req, res);
    if (!context) return;

    const filename = decodeFilename(req.headers['x-file-name']);
    const mimeType = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

    if (!filename || !isValidUpload(filename, mimeType, data)) {
      res.status(400).json({ error: 'Invalid document upload' });
      return;
    }

    // T7.1: a client that asks for it (header x-duplicate-check: warn) gets a 409 warning before an exact duplicate of a file already in
    // this company is stored; it may resend with x-duplicate-check: allow. Other callers keep the previous behaviour.
    const duplicateCheck = String(req.headers['x-duplicate-check'] ?? '').toLowerCase();
    if (duplicateCheck === 'warn') {
      const repository = repositoryOr503(res);
      if (!repository) return;
      const sha256 = crypto.createHash('sha256').update(data).digest('hex');
      const duplicates = await repository.findDuplicatesBySha256(context.activeCompanyId, sha256);
      // Existing documents' names and status are shown only to users who may view documents.
      if (duplicates.length) {
        res.status(409).json({ error: 'Duplicate document', code: 'DOCUMENT_DUPLICATE', duplicate_count: duplicates.length, duplicates: context.capabilities.includes(VIEW_CAPABILITY) ? duplicates : [] });
        return;
      }
    }

    const service = serviceOr503(res);
    if (!service) return;
    const document = await service.upload({
      companyId: context.activeCompanyId,
      actorUserId: context.user.id,
      originalFilename: filename,
      mimeType,
      data,
    });
    res.status(201).json({ document });
  }),
);

documentRouter.post(
  '/documents/:id/submit-review',
  requireSameOrigin,
  requireAuth,
  requireActiveCompany,
  requireCapability(SUBMIT_CAPABILITY),
  asyncRoute(async (req, res) => {
    const context = activeContext(req, res);
    if (!context) return;
    const service = serviceOr503(res);
    if (!service) return;
    // R6: a client that sends duplicate_check: 'warn' is told about a possible duplicate (same file, or same counterparty + reference number)
    // before submission, and may resubmit with a duplicate_reason that is audited. Other callers keep the previous behaviour.
    const duplicateReason = parseChangeReason(req.body?.duplicate_reason);
    if (duplicateReason === false) { res.status(400).json({ error: 'Invalid duplicate reason', code: 'DOCUMENT_DUPLICATE_REASON_INVALID' }); return; }
    if (req.body?.duplicate_check === 'warn' && !duplicateReason) {
      const repository = repositoryOr503(res);
      if (!repository) return;
      const current = await repository.findById(req.params.id, context.activeCompanyId);
      const duplicates = current ? await duplicateWarnings(current) : [];
      if (duplicates.length) {
        res.status(409).json({ error: 'Possible duplicate document', code: 'DOCUMENT_DUPLICATE_SUSPECTED', duplicate_count: duplicates.length, duplicates: context.capabilities.includes(VIEW_CAPABILITY) ? duplicates : [] });
        return;
      }
    }
    try {
      const document = await service.submitReview({
        documentId: req.params.id,
        companyId: context.activeCompanyId,
        actorUserId: context.user.id,
        ...(duplicateReason ? { duplicateReason } : {}),
      });
      res.status(200).json({ document });
    } catch (err) {
      if (err instanceof DocumentNotFoundError) {
        res.status(404).json({ error: 'Document not found' });
        return;
      }
      if (err instanceof DocumentReviewConflictError) {
        res.status(409).json({ error: 'Document review conflict', code: err.code });
        return;
      }
      if (err instanceof AccountingPeriodClosedError) { res.status(409).json({ error: err.message, code: err.code }); return; }
      throw err;
    }
  }),
);

documentRouter.patch(
  '/documents/:id/intake',
  requireSameOrigin,
  requireAuth,
  requireActiveCompany,
  requireCapability(EDIT_CAPABILITY),
  asyncRoute(async (req, res) => {
    const context = activeContext(req, res);
    if (!context) return;
    const { change_reason: rawReason, ...intakeBody } = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
    const changeReason = parseChangeReason(rawReason);
    const intake = changeReason === false ? null : parseIntake(intakeBody);
    if (!intake) { res.status(400).json({ error: 'Invalid document intake' }); return; }
    const expectedVersion = readExpectedRevision(req, res);
    if (expectedVersion === false) return;
    const service = serviceOr503(res);
    if (!service) return;
    try {
      const document = await service.updateIntake({ documentId: req.params.id, companyId: context.activeCompanyId, actorUserId: context.user.id, intake, expectedVersion, ...(changeReason ? { changeReason } : {}) });
      const warnings = await duplicateWarnings(document);
      res.status(200).json({ document, ...(warnings.length && context.capabilities.includes(VIEW_CAPABILITY) ? { duplicate_warnings: warnings } : {}) });
    } catch (err) {
      if (err instanceof DocumentNotFoundError) { res.status(404).json({ error: 'Document not found' }); return; }
      if (err instanceof DocumentChangeReasonRequiredError) { res.status(400).json({ error: err.message, code: err.code }); return; }
      if (err instanceof StaleRevisionError) { res.status(err.status).json({ error: err.message, code: err.code }); return; }
      if (err instanceof DocumentReviewConflictError) { res.status(409).json({ error: 'Document intake conflict', code: err.code }); return; }
      if (err instanceof AccountingPeriodClosedError) { res.status(409).json({ error: err.message, code: err.code }); return; }
      throw err;
    }
  }),
);

documentRouter.post(
  '/documents/:id/reopen',
  requireSameOrigin,
  requireAuth,
  requireActiveCompany,
  requireCapability(EDIT_CAPABILITY),
  asyncRoute(async (req, res) => {
    const context = activeContext(req, res);
    if (!context) return;
    const reasonValue = req.body?.reason;
    const reason = typeof reasonValue === 'string' ? reasonValue.trim() : '';
    if (!reason || reason.length > 500) { res.status(400).json({ error: 'Invalid reopen reason', code: 'DOCUMENT_REOPEN_REASON_REQUIRED' }); return; }
    const expectedVersion = readExpectedRevision(req, res);
    if (expectedVersion === false) return;
    const service = serviceOr503(res);
    if (!service) return;
    try {
      const document = await service.reopen({ documentId: req.params.id, companyId: context.activeCompanyId, actorUserId: context.user.id, reason, expectedVersion });
      res.status(200).json({ document });
    } catch (err) {
      if (err instanceof DocumentNotFoundError) { res.status(404).json({ error: 'Document not found' }); return; }
      if (err instanceof StaleRevisionError) { res.status(err.status).json({ error: err.message, code: err.code }); return; }
      if (err instanceof DocumentReviewConflictError) { res.status(409).json({ error: 'Document reopen conflict', code: err.code }); return; }
      if (err instanceof AccountingPeriodClosedError) { res.status(409).json({ error: err.message, code: err.code }); return; }
      throw err;
    }
  }),
);

documentRouter.post(
  '/documents/:id/review',
  requireSameOrigin,
  requireAuth,
  requireActiveCompany,
  asyncRoute(async (req, res) => {
    const context = activeContext(req, res);
    if (!context) return;

    const decision = req.body?.decision;
    const noteValue = req.body?.note;
    const allowedDecisions: DocumentReviewDecision[] = ['approved', 'incomplete', 'rejected'];
    if (!allowedDecisions.includes(decision) || (noteValue !== undefined && typeof noteValue !== 'string')) {
      res.status(400).json({ error: 'Invalid document review' });
      return;
    }

    const note = typeof noteValue === 'string' ? noteValue.trim() : '';
    if (note.length > 500 || (decision !== 'approved' && !note)) {
      res.status(400).json({ error: 'Invalid document review' });
      return;
    }

    const requiredCapability = decision === 'approved' ? APPROVE_CAPABILITY : REVIEW_CAPABILITY;
    if (!context.capabilities.includes(requiredCapability)) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const service = serviceOr503(res);
    if (!service) return;
    try {
      const document = await service.review({
        documentId: req.params.id,
        companyId: context.activeCompanyId,
        actorUserId: context.user.id,
        decision,
        note: note || null,
      });
      res.status(200).json({ document });
    } catch (err) {
      if (err instanceof DocumentNotFoundError) {
        res.status(404).json({ error: 'Document not found' });
        return;
      }
      if (err instanceof DocumentReviewConflictError) {
        res.status(409).json({ error: 'Document review conflict', code: err.code });
        return;
      }
      if (err instanceof AccountingPeriodClosedError) { res.status(409).json({ error: err.message, code: err.code }); return; }
      throw err;
    }
  }),
);

documentRouter.get(
  '/documents/:id/file',
  requireAuth,
  requireActiveCompany,
  requireCapability(VIEW_CAPABILITY),
  asyncRoute(async (req, res) => {
    const context = activeContext(req, res);
    if (!context) return;
    const repository = repositoryOr503(res);
    if (!repository) return;

    const document = await repository.findById(req.params.id, context.activeCompanyId);
    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    let data: Buffer;
    try {
      data = await readVerified(storage, document.storage_key, document.sha256);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        res.status(404).json({ error: 'Document file not found' });
        return;
      }
      throw err;
    }

    allowSameOriginPreview(res);
    res.setHeader('Content-Type', document.mime_type);
    res.setHeader('Content-Length', String(data.length));
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(document.original_filename)}`);
    res.status(200).send(data);
  }),
);


// R6: safe file replacement for a document that is still being prepared (uploaded or incomplete). Same upload validation as POST /documents,
// If-Match revision protection, period guard, and an audit entry that keeps the previous file's details. Approved and rejected documents are never changed.
documentRouter.put(
  '/documents/:id/file',
  requireSameOrigin,
  requireAuth,
  requireActiveCompany,
  requireCapability(EDIT_CAPABILITY),
  parseUploadBody,
  asyncRoute(async (req, res) => {
    const context = activeContext(req, res);
    if (!context) return;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) { res.status(404).json({ error: 'Document not found' }); return; }
    const filename = decodeFilename(req.headers['x-file-name']);
    const mimeType = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!filename || !isValidUpload(filename, mimeType, data)) { res.status(400).json({ error: 'Invalid document upload' }); return; }
    const changeReason = parseChangeReason(decodeFilename(req.headers['x-change-reason']) ?? undefined);
    if (changeReason === false) { res.status(400).json({ error: 'Invalid change reason', code: 'DOCUMENT_CHANGE_REASON_REQUIRED' }); return; }
    const expectedVersion = readExpectedRevision(req, res);
    if (expectedVersion === false) return;
    const service = serviceOr503(res);
    if (!service) return;
    try {
      const document = await service.replaceFile({ documentId: req.params.id, companyId: context.activeCompanyId, actorUserId: context.user.id, originalFilename: filename, mimeType, data, expectedVersion, changeReason });
      const warnings = await duplicateWarnings(document);
      res.status(200).json({ document, ...(warnings.length && context.capabilities.includes(VIEW_CAPABILITY) ? { duplicate_warnings: warnings } : {}) });
    } catch (err) {
      if (err instanceof DocumentNotFoundError) { res.status(404).json({ error: 'Document not found' }); return; }
      if (err instanceof StaleRevisionError) { res.status(err.status).json({ error: err.message, code: err.code }); return; }
      if (err instanceof DocumentChangeReasonRequiredError) { res.status(400).json({ error: err.message, code: err.code }); return; }
      if (err instanceof DocumentFileReplaceError) { res.status(409).json({ error: err.message, code: err.code }); return; }
      if (err instanceof AccountingPeriodClosedError) { res.status(409).json({ error: err.message, code: err.code }); return; }
      throw err;
    }
  }),
);

documentRouter.get(
  '/documents/:id/duplicates',
  requireAuth,
  requireActiveCompany,
  requireCapability(VIEW_CAPABILITY),
  asyncRoute(async (req, res) => {
    const context = activeContext(req, res);
    if (!context) return;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) { res.status(404).json({ error: 'Document not found' }); return; }
    const repository = repositoryOr503(res);
    if (!repository) return;
    const document = await repository.findById(req.params.id, context.activeCompanyId);
    if (!document) { res.status(404).json({ error: 'Document not found' }); return; }
    res.status(200).json({ duplicates: await duplicateWarnings(document) });
  }),
);

// T7.1: editable field suggestions from a digital PDF's embedded text. Read-only: nothing is stored, audited as a change, posted or approved.
// Needs document.view (the values disclose the file's content) and document.edit (suggestions only matter to someone who can change the intake). The response never carries raw PDF text.
documentRouter.get(
  '/documents/:id/suggestions',
  requireAuth,
  requireActiveCompany,
  requireCapability(VIEW_CAPABILITY),
  requireCapability(EDIT_CAPABILITY),
  asyncRoute(async (req, res) => {
    const context = activeContext(req, res);
    if (!context) return;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) { res.status(404).json({ error: 'Document not found' }); return; }
    const repository = repositoryOr503(res);
    if (!repository) return;
    const document = await repository.findById(req.params.id, context.activeCompanyId);
    if (!document) { res.status(404).json({ error: 'Document not found' }); return; }
    if (document.mime_type !== 'application/pdf') { res.status(200).json({ status: 'unsupported', fields: null }); return; }
    let data: Buffer;
    try {
      data = await readVerified(storage, document.storage_key, document.sha256);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') { res.status(404).json({ error: 'Document file not found' }); return; }
      throw err;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(await extractInvoiceSuggestions(data));
  }),
);

// Phase 2 delete: permanent removal of an unprocessed document and its file. document.delete is its own capability (Full Access holds it through the wildcard; no role gets it by default).
documentRouter.delete(
  '/documents/:id',
  requireSameOrigin,
  requireAuth,
  requireActiveCompany,
  requireCapability(DELETE_CAPABILITY),
  asyncRoute(async (req, res) => {
    const context = activeContext(req, res);
    if (!context) return;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) { res.status(400).json({ error: 'Invalid document id' }); return; }
    const service = serviceOr503(res);
    if (!service) return;
    try {
      const result = await service.deleteDocument({ documentId: req.params.id, companyId: context.activeCompanyId, actorUserId: context.user.id });
      res.status(200).json({ ...result, id: req.params.id });
    } catch (err) {
      if (err instanceof DocumentNotFoundError) { res.status(404).json({ error: 'Document not found' }); return; }
      if (err instanceof DocumentDeleteBlockedError) { res.status(409).json({ error: 'Document cannot be deleted', code: 'DOCUMENT_DELETE_BLOCKED', reason: err.reason, dependency: err.dependency }); return; }
      if (err instanceof AccountingPeriodClosedError) { res.status(409).json({ error: err.message, code: err.code }); return; }
      throw err;
    }
  }),
);
