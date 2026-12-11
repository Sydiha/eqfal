export class GroupApiError extends Error { constructor(public status: number, public code: string | null, public details?: unknown) { super(code ?? String(status)); } }
export async function groupApi<T>(url: string, init: RequestInit | undefined, onUnauthorized: () => void): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', ...init });
  if (response.status === 401) onUnauthorized();
  const json = await response.json().catch(() => null);
  if (!response.ok) throw new GroupApiError(response.status, json && typeof json.code === 'string' ? json.code : null, json?.details);
  return json as T;
}
export const jsonInit = (method: string, body: unknown): RequestInit => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
export type Company = { id: string; company_id: string | null; is_parent: boolean; is_active: boolean; name: string | null; name_ar: string | null; accessible: boolean };
export type Investment = { id: string; investor_group_company_id: string; investee_group_company_id: string; classification: string; ownership_percentage: string; effective_from: string; effective_to: string | null; control_assessment_id: string | null; exclusion_reason: string | null; version: number };
export type Assessment = { id: string; group_company_id: string; conclusion: string; effective_from: string; effective_to: string | null; basis: string; evidence_reference: string; status: string; version: number };
export type Member = { id: string; email: string; is_active: boolean; capabilities: string[] };
export type Detail = { group: { id: string; name: string; name_ar: string | null; description: string | null; status: string; version: number; ownership_source?: 'legacy' | 'interests' }; my_capabilities: string[]; companies: Company[]; hidden_company_count?: number; investments: Investment[]; assessments: Assessment[]; members: Member[] };
export type GroupAccount = { id: string; code: string; name_en: string; name_ar: string; account_type: string; statement_category: string; is_active: boolean; version: number };
