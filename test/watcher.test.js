import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import { disqualifiedBy, parseProfile, readConditions } from '../src/conditions.js';
import { fetchAanbod, findApiVersion } from '../src/dak.js';
import { matches } from '../src/filter.js';
import { updateHealth } from '../src/health.js';
import { request } from '../src/http.js';
import { runHuur } from '../src/huur.js';
import { normalize } from '../src/listing.js';
import { isOpenStatus } from '../src/status.js';

const raw = JSON.parse(await readFile(new URL('./listings.json', import.meta.url), 'utf8'));
const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const AANBOD = 'DataActionHaalUitgelogdAanbod';
const ENDPOINT = `screenservices/DAKWP/Overzicht/Woningaanbod/${AANBOD}`;
const SERVER_JS =
  'callServerAction("OnApplicationReadyServerActions", ' +
  '"screenservices/DAKWP/ActionOnApplicationReadyServerActions", "ready-v", inputs)';

// ---- DĀK version tokens ----

test('finds the apiVersion in every known call format', () => {
  assert.equal(findApiVersion(`f("${AANBOD}", "${ENDPOINT}", "v+1/a", x)`, AANBOD), 'v+1/a');
  assert.equal(findApiVersion(`f("${AANBOD}", "2a81bde4-a9fc", "${ENDPOINT}", "v+1/a", x)`, AANBOD), 'v+1/a');
  assert.equal(findApiVersion(SERVER_JS, 'OnApplicationReadyServerActions'), 'ready-v');
  assert.throws(() => findApiVersion('nothing here', AANBOD, 'x.js'), /Could not find the apiVersion/);
});

// A portal that, like the real one, rejects a wrong apiVersion.
function fakePortal({ staleTimes = 0, homes = [raw.home] } = {}) {
  let stale = staleTimes;
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('moduleversioninfo')) return Response.json({ versionToken: 'mod' });
    if (path.endsWith('Woningaanbod.mvc.js')) return new Response(`f("${AANBOD}", "guid", "${ENDPOINT}", "api-v", x)`);
    if (path.endsWith('controller.js')) return new Response(SERVER_JS);
    const { versionInfo } = JSON.parse(options.body);
    if (path.endsWith(AANBOD)) {
      const rejected = versionInfo.apiVersion !== 'api-v' || stale-- > 0;
      return Response.json({
        versionInfo: { hasApiVersionChanged: rejected },
        data: rejected ? {} : { PublicatieLijst: { List: homes }, Result: { IsSuccess: true } },
      });
    }
    return Response.json(
      { versionInfo: {}, data: { Samenwerkingsverband: { SamenwerkingsverbandId: '1', Naam: 'Regio Utrecht' } } },
      { headers: { 'Set-Cookie': 'nr2Users=crf%3dtoken%3buid%3d0; path=/' } },
    );
  };
}

test('fetches the aanbod, also when the portal deploys halfway', async () => {
  fakePortal();
  assert.equal((await fetchAanbod()).listings.length, 1);
  fakePortal({ staleTimes: 1 });
  assert.equal((await fetchAanbod()).listings.length, 1);
});

test('a lasting token mismatch or an empty aanbod is an error', async () => {
  fakePortal({ staleTimes: Infinity });
  await assert.rejects(fetchAanbod(), /does not accept our version tokens/);
  fakePortal({ homes: [] });
  await assert.rejects(fetchAanbod(), /empty aanbod/);
});

// ---- listings and filters ----

test('reads a single home', () => {
  const home = normalize(raw.home);
  assert.equal(home.rent, Number(raw.home.Eenheid.NettoHuur));
  assert.equal(home.rentMax, home.rent);
  assert.equal(home.units, 1);
  assert.ok(home.address.startsWith(raw.home.Adres.Straatnaam));
});

test('reads a cluster from its own fields, and it passes the filters', () => {
  const cluster = normalize(raw.cluster);
  assert.equal(cluster.address, 'Hoeufftlaan 8a-8b-8c-10d-10g');
  assert.deepEqual(
    [cluster.units, cluster.rent, cluster.rentMax, cluster.rooms, cluster.areaMin, cluster.area],
    [5, 660, 740, 2, 48, 58],
  );
  assert.equal(cluster.landlord, 'LEKSTEDEwonen');
  assert.deepEqual(matches(cluster, config), { matched: true });
  assert.equal(matches(cluster, { ...config, maxRent: 600 }).matched, false);
});

test('knows which project statuses are open', () => {
  for (const s of ['In verkoop', 'Voorverkoop', 'Beschikbaar', 'In verhuur', 'Inschrijving open']) assert.ok(isOpenStatus(s), s);
  for (const s of ['Binnenkort in verkoop', 'Aangekondigd', 'Verkocht', 'Inschrijving gesloten', undefined]) assert.ok(!isOpenStatus(s), s);
});

// ---- who qualifies ----

const rulesOf = (...pairs) =>
  readConditions({ SelectieCriteriaList: { List: pairs.map(([Label, Omschrijving]) => ({ Label, Omschrijving })) } }).rules;
const MINIMUM = ['Minimuminkomen', 'Er geldt een  <a href="https://x.test"><u>minimuminkomen</u></a>'];
const limits = { single: 30250, twoOrMore: 41050 };

test('checks income against the rules for your household', () => {
  const sociaal = rulesOf(
    ['Maximuminkomen 1 persoon', 'Je inkomen is niet hoger dan € 53305'],
    ['Maximuminkomen 2 of meer personen', 'Je inkomen is niet hoger dan € 58863'],
    MINIMUM,
  );
  const why = (income, persons = 1) => disqualifiedBy(sociaal, { income, persons }, limits);
  assert.match(why(30250), /minimum income/);
  assert.equal(why(30251), null);
  assert.equal(why(53305), null);
  assert.match(why(53306), /maximum income/);
  assert.match(why(41050, 2), /minimum income/);
  assert.equal(why(55000, 2), null);

  const midden = rulesOf(['Minimuminkomen 1 persoon', 'Je inkomen is hoger dan € 53305']);
  assert.match(disqualifiedBy(midden, { income: 50000, persons: 1 }, limits), /53/);
  assert.equal(disqualifiedBy(midden, { income: 50000, persons: 2 }, limits), null);
});

test('checks age and household size', () => {
  const why = (rule, profile) => disqualifiedBy(rulesOf(rule), { persons: 1, ...profile }, limits);
  const young = ['Maximum leeftijd', 'U bent jonger dan 28 jaar'];
  assert.equal(why(young, { age: 27 }), null);
  assert.match(why(young, { age: 28 }), /younger than 28/);
  assert.match(why(['Minimum leeftijd', 'Jij of je partner bent 55 jaar of ouder'], { age: 54 }), /from 55/);
  assert.match(why(['Minimum aantal personen', '3'], {}), /at least 3/);
});

test('without a profile, or with a rule it does not know, a home is kept', () => {
  assert.equal(disqualifiedBy(rulesOf(MINIMUM), null, limits), null);
  assert.equal(disqualifiedBy(rulesOf(MINIMUM), { persons: 1, age: 30 }, limits), null);
  assert.equal(disqualifiedBy(rulesOf(['Maximum leeftijd', 'iets nieuws']), { persons: 1, age: 99 }, limits), null);
  assert.equal(parseProfile(''), null);
  assert.throws(() => parseProfile('{"income":"12345"}'), (e) => !e.message.includes('12345'));
});

test('leaves out a home you do not qualify for, but not one it cannot check', async () => {
  const listings = homes(3);
  const run = await huurRunner(listings, {
    profile: { income: 20000, persons: 1 },
    fetchDetails: async (id) => {
      if (id === 'h2') throw new Error('down');
      return { SelectieCriteriaList: { List: id === 'h0' ? [{ Label: MINIMUM[0], Omschrijving: MINIMUM[1] }] : [] } };
    },
  });
  const arrived = fakeDiscord();
  await run();
  assert.deepEqual(arrived.map((e) => e.title.split(',')[0]), ['Straat 1', 'Straat 2']);
  assert.match(arrived[1].fields.at(-1).value, /niet worden gelezen/);
});

// ---- sending and remembering ----

test('alerts once per home', async () => {
  const storePath = join(await mkdtemp(join(tmpdir(), 'woningnet-')), 'seen.json');
  await writeFile(storePath, '{"entries":{}}');
  const sent = [];
  globalThis.fetch = async (url, options) => {
    sent.push(JSON.parse(options.body));
    return new Response(null, { status: 204 });
  };
  const run = () =>
    runHuur({ config, region: 'x', listings: [normalize(raw.cluster)], storePath, webhookUrl: 'https://discord.test/hook' });
  await run();
  await run();
  assert.equal(sent.length, 1);
  assert.match(sent[0].embeds[0].title, /Hoeufftlaan .* \(5 woningen\)/);
});

// Like the real Discord: refuses a message if any embed in it is invalid, or if
// it is too long as a whole.
function fakeDiscord({ refuse = () => false } = {}) {
  const arrived = [];
  globalThis.fetch = async (url, options) => {
    const { embeds } = JSON.parse(options.body);
    const chars = embeds.flatMap((e) => [e.title, e.description ?? '', e.footer?.text ?? '', ...e.fields.flatMap((f) => [f.name, f.value])]);
    if (embeds.length > 10 || chars.join('').length > 6000) return Response.json({ embeds: ['too long'] }, { status: 400 });
    const bad = embeds.findIndex((e) => refuse(e) || /\s/.test(e.image?.url ?? ''));
    if (bad !== -1) return Response.json({ embeds: [String(bad)] }, { status: 400 });
    arrived.push(...embeds);
    return new Response(null, { status: 204 });
  };
  return arrived;
}

async function huurRunner(listings, extra = {}) {
  const storePath = join(await mkdtemp(join(tmpdir(), 'woningnet-')), 'seen.json');
  await writeFile(storePath, '{"entries":{}}');
  return () => runHuur({ config, region: 'x', listings, storePath, webhookUrl: 'https://discord.test/hook', ...extra });
}

const homes = (n) => Array.from({ length: n }, (_, i) => ({ ...normalize(raw.cluster), id: `h${i}`, address: `Straat ${i}` }));

test('sends a photo link with spaces in a form Discord accepts', async () => {
  const [home] = homes(1);
  const arrived = fakeDiscord();
  await (await huurRunner([{ ...home, photo: 'https://img.test/3523 CC/a.jpg' }]))();
  assert.equal(arrived[0].image.url, 'https://img.test/3523%20CC/a.jpg');
});

test('long alerts are spread over messages Discord accepts, each sent once', async () => {
  const priority = Array.from({ length: 9 }, () => 'Voorrang voor woningzoekenden uit de wijk met een stadsurgentie');
  const listings = homes(13);
  const details = { SorteerCriteriaList: { List: priority.map((Omschrijving) => ({ Omschrijving })) } };
  const run = await huurRunner(listings.map((l) => ({ ...l, photo: 'https://img.test/a.jpg' })), { fetchDetails: async () => details });
  const arrived = fakeDiscord();
  await run();
  await run();
  assert.equal(arrived.length, 13);
  // A photo missing here would mean it only got through by the one-by-one fallback.
  assert.ok(arrived.every((e) => e.image));
});

test('one home Discord refuses does not block or repeat the others', async () => {
  const run = await huurRunner(homes(13));
  let arrived = fakeDiscord({ refuse: (e) => e.title.startsWith('Straat 4,') });
  await assert.rejects(run(), /400.*Straat 4,/);
  assert.equal(arrived.length, 12);
  arrived = fakeDiscord();
  await run();
  assert.deepEqual(arrived.map((e) => e.title.split(',')[0]), ['Straat 4']);
});

test('retries a hiccup, but not a refusal', async () => {
  const answer = (statuses) => {
    let calls = 0;
    globalThis.fetch = async () => new Response('', { status: statuses[Math.min(calls++, statuses.length - 1)] });
    return () => calls;
  };
  const fast = { delays: [1, 1] };
  let calls = answer([503, 200]);
  assert.equal((await request('https://x.test', {}, fast)).status, 200);
  assert.equal(calls(), 2);
  calls = answer([403]);
  assert.equal((await request('https://x.test', {}, fast)).status, 403);
  assert.equal(calls(), 1);
});

test('network errors never leak the webhook url', async () => {
  globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }); };
  await assert.rejects(request('https://discord.test/api/secret', {}, { delays: [] }), (error) => {
    assert.equal(error.message, 'discord.test is unreachable (ECONNRESET)');
    return true;
  });
});

// ---- health ----

test('reports an outage once, reminds weekly, and reports recovery', () => {
  const at = (hours) => new Date(Date.UTC(2026, 0, 1) + hours * 3_600_000);
  let state = {};
  const step = (hours, error) => {
    const result = updateHealth(state, { huur: error }, at(hours));
    state = result.state;
    return result.events.map((e) => e.type);
  };
  assert.deepEqual(step(0, 'boom'), []);
  assert.deepEqual(step(6, 'boom'), []);
  assert.deepEqual(step(13, 'boom'), ['down']);
  assert.deepEqual(step(19, 'boom'), []);
  assert.deepEqual(step(13 + 24 * 7, 'boom'), ['down']);
  assert.deepEqual(step(200, null), ['recovered']);
  assert.deepEqual(state, {});
  assert.deepEqual(step(201, 'blip'), []);
  assert.deepEqual(step(202, null), []);
});
