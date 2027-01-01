import { pool } from '../db/client';

/**
 * Stops every outbox relay on the shared database from feeding one consumer, and returns
 * the function that lets them resume. Integration test files run in parallel, and some run
 * a live relay, which also picks up this file's events and other files' events for it. A
 * test that counts what a consumer produced has to be the only one feeding it.
 *
 * Takes the same session advisory lock as OutboxRelay.drainConsumer, so once this resolves
 * no drain of that consumer is in flight. Skipped events are delivered after the release;
 * keep the hold short, because other files poll for theirs.
 */
export async function holdRelay(consumer: string): Promise<() => void> {
  const client = await pool.connect();
  try {
    // A busy relay can take a while to finish its batch.
    await client.query('SET statement_timeout = 50000');
    await client.query('select pg_advisory_lock(hashtextextended($1, 0))', [`outbox:${consumer}`]);
  } catch (error) {
    client.release(true);
    throw error;
  }
  // Closing the connection drops the session lock and the timeout override with it.
  return () => client.release(true);
}
