// Who a home is for: the income, age and household rules on its detail page.
//
// DĀK shows these as "Je komt niet in aanmerking" once you are logged in. The
// rules themselves are public, so they can be checked before sending an alert.
// Your own details come from the PROFILE secret, never from config.json: this
// repo is public. For the same reason no reason below mentions them.

const text = (html) => String(html ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
const amount = (s) => {
  const match = /€\s*([\d.]+)/.exec(s);
  return match ? Number(match[1].replace(/\./g, '')) : null;
};
const euro = (n) => `€ ${n.toLocaleString('nl-NL')}`;

const isAmount = (v) => Number.isFinite(v) && v >= 0;
const PROFILE_KEYS = {
  income: isAmount,
  persons: isAmount,
  age: isAmount,
  registered: (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)),
  ties: (v) => Array.isArray(v) && v.every((place) => typeof place === 'string' && place.trim()),
};

/** PROFILE='{"income":30000,"persons":1,"age":30}', every key optional. See the README. */
export function parseProfile(json) {
  if (!json?.trim()) return null;
  let profile;
  try {
    profile = JSON.parse(json);
  } catch {
    profile = null;
  }
  const valid =
    profile && typeof profile === 'object' && !Array.isArray(profile) &&
    Object.entries(profile).every(([key, value]) => Object.hasOwn(PROFILE_KEYS, key) && PROFILE_KEYS[key](value));
  // The value itself stays out of the message: logs of a public repo are public.
  if (!valid) throw new Error('PROFILE is not valid. Expected JSON like {"income":30000,"persons":1,"age":30}');
  return { persons: 1, ...profile };
}

/** The two lists of a detail page, as { rules: [{ label, text }], priority: [text] }. */
export function readConditions(details) {
  return {
    rules: (details.SelectieCriteriaList?.List ?? []).map((c) => ({ label: text(c.Label), text: text(c.Omschrijving) })),
    priority: (details.SorteerCriteriaList?.List ?? []).map((c) => text(c.Omschrijving) || text(c.Label)).filter(Boolean),
  };
}

// "Er geldt een minimuminkomen" comes without an amount. It is on every sociale
// huurwoning above the first rent limit, and means: more than the low-income
// limit for your household. Those limits change every January, see config.json.
const generalMinimum = (persons, limits) => (persons >= 2 ? limits?.twoOrMore : limits?.single) ?? null;

/** Why this profile does not qualify, or null. Unknown rules never disqualify. */
export function disqualifiedBy(rules, profile, limits) {
  if (!profile) return null;
  const { income, persons, age } = profile;

  for (const { label, text: rule } of rules) {
    if (income != null && /inkomen/i.test(label)) {
      const forSingle = /1 persoon/i.test(label);
      const forMore = /2 of meer/i.test(label);
      if ((forSingle && persons !== 1) || (forMore && persons < 2)) continue;

      if (/^minimum/i.test(label)) {
        const min = amount(rule) ?? generalMinimum(persons, limits);
        if (min != null && income <= min) return `minimum income ${euro(min)}`;
      }
      if (/^maximum/i.test(label)) {
        const max = amount(rule);
        if (max != null && income > max) return `maximum income ${euro(max)}`;
      }
    }

    if (age != null && /leeftijd/i.test(label)) {
      const youngerThan = /jonger dan (\d+)/i.exec(rule);
      const atMost = /(\d+) jaar of jonger/i.exec(rule);
      const atLeast = /(\d+) jaar of ouder/i.exec(rule);
      if (youngerThan && age >= Number(youngerThan[1])) return `only younger than ${youngerThan[1]}`;
      if (atMost && age > Number(atMost[1])) return `only up to ${atMost[1]} years old`;
      if (atLeast && age < Number(atLeast[1])) return `only from ${atLeast[1]} years old`;
    }

    if (/aantal personen/i.test(label) && /^\d+$/.test(rule)) {
      if (/^minimum/i.test(label) && persons < Number(rule)) return `at least ${rule} persons`;
      if (/^maximum/i.test(label) && persons > Number(rule)) return `at most ${rule} persons`;
    }
  }
  return null;
}

/** The rules as short lines for an alert. */
export function describeRules(rules, limits) {
  return rules.map(({ label, text: rule }) =>
    /^minimuminkomen$/i.test(label) && amount(rule) == null && limits
      ? `Minimuminkomen: meer dan ${euro(limits.single)} (1 persoon) of ${euro(limits.twoOrMore)} (2 of meer)`
      : `${label}: ${rule}`,
  );
}
