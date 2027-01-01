/**
 * Stale-tab protection. The server keeps ONE active company per session, so a second tab can change it under this one.
 * Every /api request carries the company this page is showing; the server refuses it (409) when that is no longer the active one.
 * Installed once on window.fetch so that no screen can forget it.
 */
export const COMPANY_HEADER = 'x-eqfal-company';
let screenCompany: string | null = null;
let switching = false;
let onChanged: (() => void) | null = null;
let lastRequestAt = Date.now();

export const setScreenCompany = (id: string | null) => { screenCompany = id; };
export const onCompanyChangedElsewhere = (handler: (() => void) | null) => { onChanged = handler; };
export const lastServerContact = () => lastRequestAt;
/** True when the session belongs to another company than the page: the user is asked, and the page with its entries stays. */
export function companyChangedUnderPage(sessionCompany: string | null): boolean {
  if (!screenCompany || sessionCompany === screenCompany || switching) return false;
  onChanged?.();
  return onChanged !== null;
}
/** While this tab itself is switching, requests of the previous company that are still in flight are expected to be refused. */
export async function whileSwitching<T>(work: () => Promise<T>): Promise<T> {
  switching = true;
  try { return await work(); } finally { switching = false; }
}

export function withCompanyHeader(base: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
    if (!url.startsWith('/api/')) return base(input, init);
    lastRequestAt = Date.now();
    const sent = screenCompany;
    if (!sent || url.startsWith('/api/auth/')) return base(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set(COMPANY_HEADER, sent);
    const response = await base(input, { ...init, headers });
    if (response.status === 409 && sent === screenCompany && !switching) {
      const body = await response.clone().json().catch(() => null) as { code?: string } | null;
      if (body?.code === 'COMPANY_CONTEXT_CHANGED') onChanged?.();
    }
    return response;
  };
}
