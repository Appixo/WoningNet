// Entry point. One run = one poll of the sources.
//
//   node src/index.js              check, notify, update the seen-stores
//   node src/index.js --dry-run    show what would happen, send nothing, save nothing
//   node src/index.js --seed       mark everything currently listed as already seen
//   node src/index.js --only=koop  run a single channel (huur or koop)
//
// Two independent channels:
//   huur  DĀK regio Utrecht sociale huur / vrije sector,
//         plus nieuwbouw.nl huurprojecten                 -> DISCORD_WEBHOOK_URL
//   koop  nieuwbouw.nl koopprojecten + DĀK koop           -> DISCORD_WEBHOOK_URL_KOOP
//
// State lives in data/*.json, committed back by the GitHub Action. That is the
// whole persistence layer: no database, no server, nothing to pay for.
//
// A source that cannot be reached does not fail the run: src/health.js reports it
// on Discord once it has been down for a while. The run only exits non-zero for
// things Discord cannot tell you about: a missing webhook, Discord refusing it, or
// a PROFILE that cannot be read.

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseProfile } from './conditions.js';
import { fetchAanbod } from './dak.js';
import { normalize } from './listing.js';
import { updateHealth } from './health.js';
import { runHuur } from './huur.js';
import { runKoop, runProjects } from './koop.js';
import { notifyHealth } from './notify.js';
import { readJson, writeJson } from './store.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const seedOnly = args.includes('--seed');
const only = args.find((a) => a.startsWith('--only='))?.slice('--only='.length) ?? null;
const enabled = (channel) => only === null || only === channel;

const HUUR = 'DISCORD_WEBHOOK_URL';
const KOOP = 'DISCORD_WEBHOOK_URL_KOOP';
const WEBHOOK_FOR = { huur: HUUR, 'huur:nieuwbouw': HUUR, koop: KOOP };

const dataPath = (name) => join(ROOT, 'data', name);

async function reportHealth(results) {
  const path = dataPath('health.json');
  const { data } = await readJson(path, {});
  const { state, events } = updateHealth(data, results);

  const undelivered = [];
  for (const webhook of [HUUR, KOOP]) {
    const mine = events.filter((event) => WEBHOOK_FOR[event.source] === webhook);
    if (!mine.length) continue;
    try {
      await notifyHealth(process.env[webhook], mine);
    } catch (error) {
      undelivered.push(`${mine.map((e) => `${e.source} ${e.type}`).join(', ')} (${error.message})`);
    }
  }

  if (JSON.stringify(state) !== JSON.stringify(data)) await writeJson(path, state);
  if (undelivered.length) throw new Error(`Could not report on Discord: ${undelivered.join('; ')}`);
}

async function main() {
  const config = JSON.parse(await readFile(join(ROOT, 'config.json'), 'utf8'));
  const sends = !dryRun && !seedOnly;
  const shared = { dryRun, seedOnly };
  const profile = parseProfile(process.env.PROFILE);

  if (sends && enabled('huur') && !process.env[HUUR]) {
    throw new Error(`${HUUR} is not set. Add it as a repository secret.`);
  }

  // null when a source was handled fine, otherwise what went wrong.
  const results = {};
  const attempt = async (source, fn) => {
    try {
      await fn();
      results[source] ??= null;
    } catch (error) {
      results[source] = error.message;
      // "::warning::" shows up on the run's page in GitHub without failing it.
      console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : ''}[${source}] Failed: ${error.message}`);
    }
  };

  // DĀK serves both channels: its huurwoningen, and the odd koopwoning.
  let dak = null;
  await attempt('huur', async () => {
    const { region, listings, fetchDetails } = await fetchAanbod();
    dak = { region, listings: listings.map(normalize), fetchDetails };
  });

  if (enabled('huur') && dak) {
    await attempt('huur', () =>
      runHuur({
        ...shared,
        config,
        region: dak.region,
        listings: dak.listings.filter((l) => !l.isKoop),
        fetchDetails: dak.fetchDetails,
        profile,
        storePath: dataPath('seen.json'),
        webhookUrl: process.env[HUUR],
      }),
    );
  }

  // Nieuwbouw huurprojecten share the huur channel but not its source, so they
  // run even when DĀK is down.
  if (enabled('huur') && config.nieuwbouwHuur?.enabled !== false) {
    await attempt('huur:nieuwbouw', () =>
      runProjects({
        ...shared,
        kind: 'huur',
        label: 'huur:nieuwbouw',
        config: { ...config.koop, ...config.nieuwbouwHuur },
        storePath: dataPath('seen-huur-projects.json'),
        webhookUrl: process.env[HUUR],
      }),
    );
  }

  if (enabled('koop') && config.koop?.enabled !== false) {
    if (sends && !process.env[KOOP]) {
      // The koop channel must never take the huur alerts down with it: without
      // its own webhook it simply sits out this run.
      console.warn(`[koop] ${KOOP} is not set. Skipping the koop channel.`);
    } else {
      await attempt('koop', () =>
        runKoop({
          ...shared,
          config: config.koop,
          dakKoop: dak?.listings.filter((l) => l.isKoop) ?? [],
          storePath: dataPath('seen-koop.json'),
          webhookUrl: process.env[KOOP],
        }),
      );
    }
  }

  if (sends) {
    await reportHealth(results);
    return;
  }

  // By hand you want to know right away, so here any failure does count.
  if (dryRun) console.log('\nDry run: nothing sent, nothing saved.');
  const failed = Object.keys(results).filter((source) => results[source]);
  if (failed.length) throw new Error(`could not check ${failed.join(', ')}`);
}

main().catch((error) => {
  console.error(`Failed: ${error.message}`);
  process.exitCode = 1;
});
