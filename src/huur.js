// The huur channel: DĀK regio Utrecht aanbod, filtered by config.json, alerts
// for homes that were not in data/seen.json yet.

import { byChance, chanceOf } from './chance.js';
import { describeRules, disqualifiedBy, readConditions } from './conditions.js';
import { matches } from './filter.js';
import { mapLimit } from './http.js';
import { notifyHuur } from './notify.js';
import { readJson, writeJson } from './store.js';

// Keep ids only while their listing could still be live. Without this the store
// grows forever and a re-published id would be wrongly treated as already seen.
function prune(entries) {
  const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
  return Object.fromEntries(
    Object.entries(entries).filter(([, closesAt]) => {
      const time = new Date(closesAt).getTime();
      return !Number.isFinite(time) || time > cutoff;
    }),
  );
}

const DETAIL_CONCURRENCY = 4;

export async function runHuur({
  config, region, listings, fetchDetails, profile = null, storePath, webhookUrl, dryRun, seedOnly,
}) {
  const matched = [];
  const skipped = [];
  for (const listing of listings) {
    const verdict = matches(listing, config);
    (verdict.matched ? matched : skipped).push({ listing, reason: verdict.reason });
  }

  console.log(`[huur] ${region}: ${listings.length} listings online, ${matched.length} match your config`);

  const { data, existed } = await readJson(storePath, { entries: {} });
  const entries = data.entries ?? {};

  // Conditions are one request per home, so only look them up where they matter:
  // homes that would be sent now, or all matches when explaining a dry run.
  const toCheck = matched.filter(({ listing }) => dryRun || !(listing.id in entries)).map((m) => m.listing);
  const disqualified = new Map();
  let unreadable = 0;
  if (fetchDetails && !seedOnly) {
    await mapLimit(toCheck, DETAIL_CONCURRENCY, async (listing) => {
      try {
        const { rules, priority } = readConditions(await fetchDetails(listing.id));
        listing.conditions = describeRules(rules, config.minimumIncome);
        listing.priority = priority;
        listing.chance = chanceOf(listing, profile, config);
        const reason = disqualifiedBy(rules, profile, config.minimumIncome);
        if (reason) disqualified.set(listing.id, reason);
      } catch (error) {
        // Never hide a home over this: send it and say the rules are unknown.
        unreadable += 1;
        listing.conditions = null;
        if (unreadable === 1) console.warn(`[huur] Could not read the conditions of ${listing.address}: ${error.message}`);
      }
    });
  }
  if (disqualified.size) console.log(`[huur] ${disqualified.size} left out: your profile does not qualify`);

  const qualified = matched.filter(({ listing }) => !disqualified.has(listing.id));
  for (const { listing } of matched) {
    if (!disqualified.has(listing.id)) continue;
    // The logs of a public repo are public, and the exact rule says something about you.
    const reason = process.env.GITHUB_ACTIONS ? 'your profile does not qualify' : disqualified.get(listing.id);
    skipped.push({ listing, reason });
  }
  const fresh = qualified.filter(({ listing }) => !(listing.id in entries)).map((m) => m.listing);

  if (dryRun) {
    console.log(`\n--- huur matches (${qualified.length}) ---`);
    for (const { listing } of qualified) {
      const tags = [
        listing.isLoting ? 'LOTING' : null,
        listing.isVrijeSector ? 'VRIJE SECTOR' : null,
        listing.isNieuwbouw ? 'NIEUWBOUW' : null,
        listing.label || null,
      ].filter(Boolean).join(',');
      const isNew = listing.id in entries ? '' : '  <- would notify';
      console.log(
        `  EUR${String(listing.rent).padStart(7)} | ${String(listing.rooms)}k | ` +
          `${String(listing.area).padStart(6)}m2 | ${listing.city}, ${listing.address}` +
          `${tags ? ` [${tags}]` : ''}${isNew}`,
      );
      if (listing.chance && !process.env.GITHUB_ACTIONS) console.log(`      ${listing.chance.level}: ${listing.chance.reason}`);
    }
    console.log(`\n--- huur skipped (${skipped.length}) ---`);
    for (const { listing, reason } of skipped) {
      console.log(`  ${listing.city}, ${listing.address} — ${reason}`);
    }
    return;
  }

  const nextEntries = prune({ ...entries });
  // Homes you do not qualify for are not remembered, so they still come through
  // if your profile changes while they are open.
  for (const { listing } of qualified) nextEntries[listing.id] = listing.closesAt;

  // A first run would otherwise fire every currently-open listing at once. Seed
  // silently instead, so the first real alert is a genuinely new home.
  if (seedOnly || !existed) {
    await writeJson(storePath, { entries: nextEntries });
    console.log(`[huur] Seeded ${Object.keys(nextEntries).length} listings as already seen. No alerts sent.`);
    return;
  }

  if (fresh.length) {
    const ordered = byChance(fresh);
    const unsent = new Set(ordered);
    try {
      await notifyHuur(webhookUrl, ordered, (i) => unsent.delete(ordered[i]));
    } finally {
      // Also when sending failed halfway: what arrived must not be sent again,
      // and what did not arrive must be tried again next run.
      for (const listing of unsent) delete nextEntries[listing.id];
      await writeJson(storePath, { entries: nextEntries });
    }
    console.log(`[huur] Sent ${fresh.length} alert${fresh.length === 1 ? '' : 's'}:`);
    for (const listing of fresh) console.log(`  ${listing.city}, ${listing.address} — ${listing.url}`);
  } else {
    console.log('[huur] No new listings.');
    await writeJson(storePath, { entries: nextEntries });
  }
}
