import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { db } from './db';
import { corroboratesInvoice, type Evidence } from './evidence';

const candidatesSql = readFileSync(join(__dirname, 'candidates.sql'), 'utf8');
type Candidate = Evidence & { transaction_id: string; invoice_id: string };

export async function runAutoMatching(siren: string): Promise<number> {
  const client = await db.connect();
  try {
    await client.query('begin isolation level read committed');
    // Manual writers need no special protocol. Once these locks are granted,
    // a fresh snapshot sees their decisions and both endpoints stay stable until commit.
    await client.query('lock table transaction in share row exclusive mode');
    await client.query('lock table account, company, buying_invoice in share mode');
    const companies = await client.query('select id from company where siren = $1', [siren]);
    if (companies.rowCount !== 1) throw new Error('Expected exactly one company for SIREN');

    const candidates = await client.query<Candidate>(candidatesSql, [companies.rows[0].id]);
    const links = candidates.rows.filter(corroboratesInvoice);
    const result = await client.query(`
      update transaction t set matched_invoice_id = link.invoice_id
      from unnest($1::uuid[], $2::uuid[]) as link(transaction_id, invoice_id)
      where t.id = link.transaction_id and t.matched_invoice_id is null
        and not exists (select from transaction claim where claim.matched_invoice_id = link.invoice_id)
    `, [links.map(link => link.transaction_id), links.map(link => link.invoice_id)]);
    await client.query('commit');
    return result.rowCount ?? 0;
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}
