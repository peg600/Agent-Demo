import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { loadRootEnv } from '../config.js';
import { auctionEvents, auctions } from './schema.js';
import { guardianAutumnCatalogue } from './seeds/guardian.js';

loadRootEnv();
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('Set DATABASE_URL before importing the Guardian catalogue.');
const { event, sessions } = guardianAutumnCatalogue();
const pool = new Pool({
  connectionString,
  max: 1,
  connectionTimeoutMillis: 3000,
  statement_timeout: 10000,
});
pool.on('error', () => {});
try {
  await drizzle(pool).transaction(async (tx) => {
    await tx.execute('SELECT pg_advisory_xact_lock(2061127, 20)');
    const [savedEvent] = await tx
      .insert(auctionEvents)
      .values(event)
      .onConflictDoUpdate({
        target: auctionEvents.id,
        // Only update fields attested by this source. Keep any separately sourced preview times.
        set: {
          title: event.title,
          city: event.city,
          venue: event.venue,
          address: event.address,
          startsAt: event.startsAt,
          endsAt: event.endsAt,
          description: event.description,
          sourceNote: event.sourceNote,
        },
        setWhere: sql`NOT ${auctionEvents.isDemo} AND ${auctionEvents.sourceUrl} = ${event.sourceUrl}`,
      })
      .returning({ id: auctionEvents.id });
    if (!savedEvent) throw new Error('Existing event belongs to another source.');
    for (const session of sessions) {
      const [saved] = await tx
        .insert(auctions)
        .values(session)
        .onConflictDoUpdate({
          target: auctions.id,
          set: {
            title: session.title,
            category: session.category,
            subjects: session.subjects,
            startsAt: session.startsAt,
            endsAt: session.endsAt,
            ...(session.hall && { hall: session.hall }),
            description: session.description,
            sourceNote: session.sourceNote,
          },
          setWhere: sql`NOT ${auctions.isDemo} AND ${auctions.sourceUrl} = ${session.sourceUrl} AND ${auctions.eventId} = ${event.id}`,
        })
        .returning({ id: auctions.id });
      if (!saved) throw new Error('Existing session belongs to another source.');
    }
  });
  console.info(`Synced 1 Guardian auction event and ${sessions.length} official sessions.`);
} catch {
  // Database errors may include a connection string or parameter values.
  console.error(
    'Guardian catalogue sync failed. Check the database, migrations and existing ID ownership. Transaction rolled back.',
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
