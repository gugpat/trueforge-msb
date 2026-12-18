import { purgeSecretResidue } from './backend/boxlitePurge';

// Operator entry point, run only while the gateway (and so the BoxLite runtime) is stopped: `boxlite:purge <home>`.
const [home] = process.argv.slice(2);
if (home === undefined || home === '') {
  process.stderr.write('usage: boxlite:purge <boxlite home>\n');
  process.exit(2);
}
try {
  purgeSecretResidue({ home });
} catch (error) {
  const detail = (e: unknown): string => (e instanceof Error ? e.message : 'unknown error');
  const cause = error instanceof Error && error.cause !== undefined ? ` (${detail(error.cause)})` : '';
  process.stderr.write(`purging the boxlite home failed: ${detail(error)}${cause}\n`);
  process.exit(1);
}
