import type { PoolClient } from 'pg';
import { db } from './pool';

/** Read a PostgreSQL timeout in positive whole milliseconds. Reject invalid overrides before opening a transaction. */
function timeout(name: string, fallback: number) {
  const ms = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(ms) || ms < 1 || ms > 2147483647) throw new Error('Invalid ' + name);
  return ms + 'ms';
}

/** Run work with the resolved company ID under table locks and return its result after commit. A failed operation discards the connection so unfinished writes roll back. */
export async function withCompany<T>(siren: string, work: (client: PoolClient, company: string) => Promise<T>) {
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
