import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import { version } from '../package.json';
import { db } from './db';
import { matchReason, supplierReader, type Evidence } from './evidence';

const candidatesSql = readFileSync(join(__dirname, 'candidates.sql'), 'utf8');
type Candidate = Evidence & { transaction_id: string; invoice_id: string };

function timeout(name: string, fallback: number) {
  const ms = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(ms) || ms < 1 || ms > 2147483647) throw new Error('Invalid ' + name);
  return ms + 'ms';
}

async function withCompany<T>(siren: string, work: (client: PoolClient, company: string) => Promise<T>) {
  const limits = [timeout('MATCH_LOCK_MS', 2000), timeout('MATCH_STATEMENT_MS', 5000),
    timeout('MATCH_IDLE_MS', 3000)];
  const client = await db.connect();
  let disconnected: Error | undefined;
  const onError = (error: Error) => { disconnected = error; };
  client.on('error', onError);
  let discard = false;
  try {
    await client.query('begin isolation level read committed');
    await client.query(`select set_config('lock_timeout',$1,true), set_config('statement_timeout',$2,true),
      set_config('idle_in_transaction_session_timeout',$3,true)`, limits);
    await client.query('lock table transaction in share row exclusive mode');
    await client.query('lock table account, company, buying_invoice in share mode');
    const companies = await client.query('select id from company where siren = $1', [siren]);
    if (companies.rowCount !== 1) throw new Error('Expected exactly one company for SIREN');
    const result = await work(client, companies.rows[0].id);
    await client.query('commit');
    return result;
  } catch (error) {
    // Closing a failed backend rolls the transaction back, including trigger writes.
    discard = true;
    throw disconnected ?? error;
  } finally {
    client.removeListener('error', onError);
    client.release(discard || !!disconnected);
  }
}

export function runAutoMatching(siren: string, run = randomUUID()) {
  return withCompany(siren, async (client, company) => {
    await client.query('insert into match_run(id,company_id,matcher_version) values ($1,$2,$3)',
      [run, company, version]);
    const candidates = await client.query<Candidate>(candidatesSql, [company]);
    // Check merchant identity across the company's history, once per run.
    // Amount, date, claims and status still govern which bills can compete.
    const names = await client.query<{ name: string | null }>(`
      select distinct matching_supplier(supplier_name) as name from (
        select distinct supplier_name from buying_invoice
        where company_id=$1 and deleted_at is null and supplier_name is not null
      ) suppliers
    `, [company]);
    const readSupplier = supplierReader(names.rows.map(row => row.name));
    const missingNumbers = new Set(candidates.rows.filter(row => row.invoice_number === null).map(row => row.invoice_id));
    for (const invoice of missingNumbers) console.warn(`Review invoice ${invoice}: missing invoice number`);
    const links = candidates.rows.flatMap(row => {
      const reason = matchReason(row, readSupplier);
      return reason ? [{ ...row, reason }] : [];
    });
    const result = await client.query(`
      with changed as (
        update transaction t set matched_invoice_id = link.invoice_id
        from unnest($1::uuid[], $2::uuid[], $3::text[]) as link(transaction_id, invoice_id, reason)
        where t.id = link.transaction_id and t.matched_invoice_id is null
          and not exists (select from transaction claim where claim.matched_invoice_id = link.invoice_id)
        returning t.id, t.matched_invoice_id, t.assignment_version, link.reason
      )
      insert into match_link(run_id,transaction_id,previous_invoice_id,invoice_id,assignment_version,reason)
      select $4,id,null,matched_invoice_id,assignment_version,reason from changed
    `, [links.map(link => link.transaction_id), links.map(link => link.invoice_id),
      links.map(link => link.reason), run]);
    return result.rowCount ?? 0;
  });
}

export function correctLink(siren: string, run: string, payment: string, invoice: string) {
  return withCompany(siren, async (client, company) => {
    const result = await client.query(`
      select l.* from match_link l join match_run r on r.id=l.run_id
      join transaction t on t.id=l.transaction_id join account a on a.id=t.account_id
      join buying_invoice i on i.id=l.invoice_id
      where r.company_id=$1 and a.company_id=$1 and i.company_id=$1
        and l.run_id=$2 and l.transaction_id=$3 and l.invoice_id=$4
      for update of l
    `, [company, run, payment, invoice]);
    const link = result.rows[0];
    if (!link) throw new Error('No matching recorded automatic assignment');
    if (link.corrected_at) return 'Already corrected';
    const changed = await client.query(`update transaction set matched_invoice_id=$1, matching_paused=true
      where id=$2 and matched_invoice_id=$3 and assignment_version=$4`,
    [link.previous_invoice_id, payment, invoice, link.assignment_version]);
    if (changed.rowCount !== 1) throw new Error('Assignment has changed');
    await client.query(`update match_link set corrected_at=clock_timestamp(), corrected_by=session_user
      where run_id=$1 and transaction_id=$2`, [run, payment]);
    return 'Corrected';
  });
}
