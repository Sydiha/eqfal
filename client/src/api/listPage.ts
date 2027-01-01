export type Paging = { page: number; page_size: number; pages: number; total: number };
export type ListParams = Record<string, string | null | undefined>;

/** Query text of the filters that have a value, in the order given. */
export const listQuery = (params: ListParams): string => new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => Boolean(entry[1]))).toString();

/** One page of a list that the server filters, counts and orders. */
export const fetchListPage = (url: string, query: string): Promise<Response> => fetch(`${url}?${query}`, { credentials: 'same-origin' });
