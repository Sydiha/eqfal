import type { Pool } from 'pg';
import { computeLine, computeTotals, formatMoney } from '../../src/modules/invoices/invoice-math';

/** A submitted invoice saved before the VAT rate of purchase lines was checked: its lines keep the rate that was typed then. */
export async function storeEarlierRates(pool: Pool, invoiceId: string, lines: ReadonlyArray<Record<string, unknown>>) {
  const amounts = lines.map((l) => computeLine(l as never)), totals = computeTotals(amounts);
  const client = await pool.connect();
  try {
    await client.query('BEGIN'); await client.query("SET LOCAL session_replication_role='replica'"); // this transaction only: a submitted invoice cannot be edited
    for (const [i, a] of amounts.entries()) await client.query('UPDATE invoice_lines SET vat_rate=$3,vat_amount=$4,total_amount=$5 WHERE invoice_id=$1 AND line_number=$2', [invoiceId, i + 1, a.vat_rate, formatMoney(a.vat), formatMoney(a.total)]);
    await client.query('UPDATE invoices SET vat_amount=$2,total_amount=$3 WHERE id=$1', [invoiceId, totals.vat_amount, totals.total_amount]);
    await client.query('COMMIT');
  } finally { client.release(); }
}
