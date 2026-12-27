// Discord webhook delivery.
//
// One embed per home or project, batched 10 at a time (Discord's hard cap per
// message). A webhook needs no bot, no OAuth and no hosting — just the URL.
// The huur and koop channels each have their own webhook, so each can go to
// its own Discord channel and be muted or shared independently.

import { request, sleep } from './http.js';
import { isOpenStatus } from './status.js';

const EMBEDS_PER_MESSAGE = 10;
const CHARS_PER_MESSAGE = 5800; // Discord allows 6000 over all embeds together
const MAX_RATE_LIMIT_WAITS = 5;

const euro = (amount) =>
  new Intl.NumberFormat('nl-NL', { style: 'currency', currency: 'EUR' }).format(amount);

function formatDeadline(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'onbekend';
  return new Intl.DateTimeFormat('nl-NL', {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
    timeZone: 'Europe/Amsterdam',
  }).format(date);
}

async function post(webhookUrl, payload, waits = 0) {
  // No blind retries here: a message that did arrive would be posted twice.
  const res = await request(
    webhookUrl,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
    { delays: [] },
  );

  // Discord answers 429 with the time to wait.
  if (res.status === 429 && waits < MAX_RATE_LIMIT_WAITS) {
    const { retry_after: retryAfter = 2 } = await res.json().catch(() => ({}));
    await sleep((retryAfter + 0.5) * 1000);
    return post(webhookUrl, payload, waits + 1);
  }

  if (!res.ok) {
    const error = new Error(`Discord webhook returned ${res.status}: ${await res.text()}`);
    error.status = res.status;
    throw error;
  }
}

const embedLength = ({ title = '', description = '', footer, fields = [] }) =>
  title.length + description.length + (footer?.text.length ?? 0) +
  fields.reduce((sum, { name, value }) => sum + name.length + value.length, 0);

// Splits embeds into messages that stay within both of Discord's limits.
export function batches(embeds) {
  const result = [];
  let size = 0;
  for (const embed of embeds) {
    const length = embedLength(embed);
    const current = result.at(-1);
    if (current && current.length < EMBEDS_PER_MESSAGE && size + length <= CHARS_PER_MESSAGE) {
      current.push(embed);
      size += length;
    } else {
      result.push([embed]);
      size = length;
    }
  }
  return result;
}

// Calls onSent(index) for every embed that arrived, so that the caller can
// remember those even when a later one fails.
async function send(webhookUrl, header, embeds, onSent = () => {}) {
  let content = header;
  const deliver = async (part) => {
    await post(webhookUrl, { content, embeds: part, allowed_mentions: { parse: [] } });
    content = undefined;
  };

  let refused = null;
  let i = 0; // index of the first embed in this batch
  for (const batch of batches(embeds)) {
    try {
      await deliver(batch);
      batch.forEach((_, j) => onSent(i + j));
    } catch (error) {
      if (error.status !== 400) throw error;
      // One invalid embed makes Discord refuse the whole message. Send them one
      // by one, without the photo (the usual culprit), so the rest gets through.
      for (const [j, { image, ...embed }] of batch.entries()) {
        try {
          await deliver([embed]);
          onSent(i + j);
        } catch (single) {
          if (single.status !== 400) throw single;
          refused ??= new Error(`${single.message} (for ${embed.title})`);
        }
      }
    }
    i += batch.length;
  }
  if (refused) throw refused;
}

// The portal serves photo links with raw spaces in them, which Discord refuses.
// Parsing encodes those; a link that cannot be parsed is left out.
function image(url) {
  return url && URL.canParse(url) ? { image: { url: new URL(url).href } } : {};
}

// ---------------------------------------------------------------- huur ----

const CHANCE = { good: '🟢 **Goede kans**', fair: '🟡 **Redelijke kans**', poor: '⚪ **Kleine kans**' };

const chanceLine = ({ chance }) => (chance ? `${CHANCE[chance.level]}: ${chance.reason}` : '');

function huurColor(listing) {
  if (listing.chance?.level === 'good') return 0x27ae60; // green, whatever kind of home it is
  if (listing.isLoting) return 0xf5a623;      // orange — speed genuinely matters
  if (listing.isVrijeSector) return 0x9b51e0; // purple — no inschrijfduur needed
  return 0x2f80ed;                            // blue — regular aanbod
}

function huurTags(listing) {
  const tags = [];
  if (listing.isLoting) tags.push('LOTING');
  if (listing.isVrijeSector) tags.push('VRIJE SECTOR');
  if (listing.isNieuwbouw) tags.push('NIEUWBOUW');
  const label = listing.label.toUpperCase();
  if (label && !tags.includes(label)) tags.push(label);
  return tags;
}

// "3", or "2 - 3" for a cluster whose homes differ.
const range = (min, max, format = String) => (min === max ? format(max) : `${format(min)} - ${format(max)}`);

// Discord refuses empty field values and anything over 1024 characters.
const fieldText = (s) => (s.length > 1024 ? `${s.slice(0, 1023)}…` : s);

function conditionFields({ conditions, priority }) {
  if (conditions === null) return [{ name: 'Voorwaarden', value: 'Konden niet worden gelezen, check de advertentie', inline: false }];
  return [
    ...(conditions?.length ? [{ name: 'Voorwaarden', value: fieldText(conditions.join('\n')), inline: false }] : []),
    // Whoever meets the first one goes first, so this shows your real chances.
    ...(priority?.length
      ? [{ name: 'Volgorde', value: fieldText(priority.map((p, i) => `${i + 1}. ${p}`).join('\n')), inline: false }]
      : []),
  ];
}

function huurEmbed(listing) {
  return {
    title: `${listing.address}, ${listing.city}${listing.units > 1 ? ` (${listing.units} woningen)` : ''}`,
    url: listing.url,
    description: [chanceLine(listing), listing.district, huurTags(listing).join(' · ')].filter(Boolean).join('\n'),
    color: huurColor(listing),
    fields: [
      { name: 'Huur', value: listing.rentMax ? range(listing.rent, listing.rentMax, euro) : 'onbekend', inline: true },
      { name: 'Kamers', value: range(listing.roomsMin, listing.rooms), inline: true },
      { name: 'Oppervlakte', value: `${range(listing.areaMin, listing.area)} m²`, inline: true },
      { name: 'Type', value: listing.type || 'onbekend', inline: true },
      { name: 'Energielabel', value: listing.energyLabel || 'onbekend', inline: true },
      { name: 'Verhuurder', value: listing.landlord || 'onbekend', inline: true },
      { name: 'Reageren tot', value: formatDeadline(listing.closesAt), inline: false },
      ...conditionFields(listing),
    ],
    ...image(listing.photo),
    footer: { text: `DĀK regio Utrecht · id ${listing.id}` },
    timestamp: listing.publishedAt,
  };
}

export async function notifyHuur(webhookUrl, listings, onSent) {
  if (!listings.length) return;
  const n = listings.length;
  const good = listings.filter((l) => l.chance?.level === 'good').length;
  const header =
    `🏠 **${n} nieuwe woning${n === 1 ? '' : 'en'}** in regio Utrecht` +
    (good ? `, 🟢 **${good} met een goede kans**` : '');
  await send(webhookUrl, header, listings.map(huurEmbed), onSent);
}

// ---------------------------------------------------------------- koop ----

function koopColor(event) {
  if (event.item.source === 'DĀK') return 0x00b8d9;     // teal — corporation selling
  if (event.kind === 'sale-start') return 0xeb5757;     // red — just opened, act now
  if (isOpenStatus(event.item.status)) return 0x27ae60; // green — open
  return 0xf2c94c;                                      // yellow — announced, register interest
}

function koopEmbed(event, kind) {
  const { item } = event;
  const detail = item.detail ?? {};
  const dates = detail.dates ?? {};
  const isHuur = kind === 'huur';

  const headline =
    event.kind === 'sale-start'
      ? `🔔 **${isHuur ? 'Verhuur' : 'Verkoop'} gestart** (was: ${event.from})`
      : item.source === 'DĀK'
        ? '🏷️ Koopwoning via DĀK'
        : `🆕 Nieuw ${isHuur ? 'huurproject' : 'project'} · ${item.status}`;

  const fields = [
    { name: isHuur ? 'Huur' : 'Prijs', value: item.priceText || 'op aanvraag', inline: true },
    { name: 'Woningen', value: item.availability || 'onbekend', inline: true },
    { name: 'Status', value: item.status, inline: true },
  ];
  if (dates.voorverkoop) fields.push({ name: 'Voorverkoop', value: dates.voorverkoop, inline: true });
  if (dates.startVerkoop) fields.push({ name: 'Start verkoop', value: dates.startVerkoop, inline: true });
  if (dates.oplevering) fields.push({ name: 'Oplevering', value: dates.oplevering, inline: true });
  if (detail.developer) fields.push({ name: 'Ontwikkelaar', value: detail.developer, inline: true });

  return {
    title: `${item.name} — ${item.place}`,
    url: item.url,
    description: [headline, [item.district, item.types].filter(Boolean).join(' · ')].filter(Boolean).join('\n'),
    color: koopColor(event),
    fields,
    ...image(item.photo),
    footer: {
      text: [item.source, item.municipality ? `gemeente ${item.municipality}` : null, item.id].filter(Boolean).join(' · '),
    },
    timestamp: new Date().toISOString(),
  };
}

export async function notifyProjects(webhookUrl, events, kind = 'koop', onSent) {
  if (!events.length) return;
  const n = events.length;
  const started = events.filter((e) => e.kind === 'sale-start').length;
  const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  const header =
    kind === 'huur'
      ? started
        ? `🏗️ **${plural(started, 'nieuwbouw-huurproject', 'nieuwbouw-huurprojecten')} in verhuur gegaan** — inschrijven kan nu`
        : `🏗️ **${plural(n, 'nieuw nieuwbouw-huurproject', 'nieuwe nieuwbouw-huurprojecten')}** in jouw gebied`
      : started
        ? `🏗️ **${plural(started, 'project', 'projecten')} in verkoop gegaan** — inschrijven kan nu`
        : `🏗️ **${plural(n, 'nieuwe koopkans', 'nieuwe koopkansen')}** in jouw gebied`;
  await send(webhookUrl, header, events.map((event) => koopEmbed(event, kind)), onSent);
}

// -------------------------------------------------------------- health ----

const SOURCE_NAMES = {
  huur: 'DĀK (huurwoningen)',
  'huur:nieuwbouw': 'nieuwbouw.nl (huurprojecten)',
  koop: 'nieuwbouw.nl (koopprojecten)',
};

export async function notifyHealth(webhookUrl, events) {
  await send(
    webhookUrl,
    undefined,
    events.map(({ type, source, since, error }) => {
      const name = SOURCE_NAMES[source] ?? source;
      return type === 'down'
        ? {
            title: `⚠️ ${name} werkt niet`,
            description: `Geen meldingen van deze bron sinds ${formatDeadline(since)}.\n\`\`\`${error.slice(0, 1000)}\`\`\``,
            color: 0x828282,
          }
        : { title: `✅ ${name} werkt weer`, description: `Lag eruit sinds ${formatDeadline(since)}.`, color: 0x27ae60 };
    }),
  );
}
