/**
 * Start command for hosts without a separate release step (Render's free plan,
 * render-api.yaml): apply migrations, sync the game list, then start the API in this same
 * process.
 *
 *   node --require ./dist/instrument.js dist/start.js
 *
 * A plain node command, so it needs no shell (`sh -c "a && b"` broke on Render, which kept
 * the inner quotes). Paid hosts keep the separate release job (`node dist/db/migrate.js`)
 * and the image's default `dist/main.js`. The migration's advisory lock makes a second
 * instance wait instead of racing.
 */
import { runMigrations } from './db/migrate';

async function start(): Promise<void> {
  try {
    await runMigrations();
  } catch (error: unknown) {
    console.error('migration failed, not starting the API:', error);
    process.exit(1);
  }
  try {
    // Games are configuration (packages/game-configs/games.json): upsert them so a new
    // database has games to play. Loaded after migrations, since it needs the tables.
    const { seed } = await import('./db/seed');
    await seed();
  } catch (error: unknown) {
    console.error('game sync failed, not starting the API:', error);
    process.exit(1);
  }
  // Loaded only after migrations: main.ts boots the app as soon as it is imported, and
  // handles its own startup errors.
  await import('./main');
}

void start();
