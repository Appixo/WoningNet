// How likely a home is to go to you: good, fair or poor, with the reason.
//
// DĀK does not look at who reacts first. It sorts everyone by the list under
// "Volgorde": whoever meets the first line goes first, ties are broken by the next
// line, and usually the longest inschrijfduur decides at the end. So what matters
// is which large groups are placed before you, and what decides after that.

const YEAR = 365.25 * 24 * 60 * 60 * 1000;
const RANK = { good: 0, fair: 1, poor: 3 };
const UNKNOWN = 2;

const plain = (s) => s.toLowerCase().replace(/[^\p{L}\d]+/gu, ' ').trim();

// One line of the list: { mine } says whether you are in that group (null when your
// profile does not tell), { perk } is set when being in it is a real advantage.
// Returns null for what does not sort large groups: urgentie, doorschuivers and
// other exceptions, which are few people and still shown in the alert.
function group(line, { income, persons, age, ties }, limits) {
  const known = (value, test) => (value == null ? null : test(value));
  let match;

  if (/laag inkomen/i.test(line)) {
    const limit = persons >= 2 ? limits?.twoOrMore : limits?.single;
    return { name: 'lage inkomens', mine: limit == null ? null : known(income, (v) => v <= limit) };
  }
  if ((match = /minimaal (\d+) personen/i.exec(line))) {
    return { name: `huishoudens van ${match[1]} of meer`, mine: persons >= Number(match[1]) };
  }
  if ((match = /maximaal (\d+) personen/i.exec(line))) {
    return { name: `huishoudens tot ${match[1]} personen`, mine: persons <= Number(match[1]) };
  }
  // Before "jonger dan": one line reads "ouder dan 55 en jonger dan 65".
  if ((match = /ouder dan (\d+)/i.exec(line))) {
    return { name: `${match[1]}-plussers`, mine: known(age, (v) => v >= Number(match[1])) };
  }
  if ((match = /jonger dan (\d+)/i.exec(line))) {
    return { name: `mensen onder de ${match[1]}`, mine: known(age, (v) => v < Number(match[1])), perk: true };
  }
  if ((match = /maatschappelijke binding met (.+)/i.exec(line))) {
    const place = plain(match[1]);
    return {
      name: `mensen met binding met ${match[1].trim()}`,
      mine: known(ties, (v) => v.some((tie) => plain(tie) === place)),
      perk: true,
      local: true,
    };
  }
  return null;
}

const years = (n) => `${Math.floor(n)} jaar`;

/** { level: 'good' | 'fair' | 'poor', reason } or null when it cannot be told. */
export function chanceOf(listing, profile, config, now = Date.now()) {
  if (!profile || !listing.priority?.length) return null;
  const groups = listing.priority.map((line) => group(line, profile, config.minimumIncome)).filter(Boolean);

  const firstAhead = groups.findIndex((g) => g.mine === false);
  const ahead = groups[firstAhead];
  const perk = groups.findIndex((g) => g.perk && g.mine);
  const perkFirst = perk >= 0 && (!ahead || perk < firstAhead);

  // Something about you is missing from the profile, and it could change the answer.
  if (groups.some((g, i) => g.mine === null && !(perkFirst && i > perk))) return null;

  if (perk >= 0) {
    const { name, local } = groups[perk];
    if (!perkFirst) return { level: 'fair', reason: `${name} hebben voorrang, maar ${ahead.name} gaan eerst` };
    // People from one village are few. An age group is large, so there it still
    // matters who comes next.
    if (local || !ahead) return { level: 'good', reason: `${name} hebben voorrang, en daar hoor jij bij` };
    return { level: 'fair', reason: `${name} gaan eerst en daar hoor jij bij, maar daarna gaan ${ahead.name} voor` };
  }
  if (ahead) return { level: 'poor', reason: `${ahead.name} gaan voor` };
  if (listing.isLoting) return { level: 'fair', reason: 'loting, je inschrijfduur telt niet mee' };

  const typical = listing.rooms <= 2 ? config.typicalWait?.twoRooms : config.typicalWait?.larger;
  if (!profile.registered || !typical) return null;
  const waited = (now - Date.parse(profile.registered)) / YEAR;
  const level = waited >= typical ? 'good' : waited >= typical * 0.75 ? 'fair' : 'poor';
  return { level, reason: `inschrijfduur beslist: jij ${years(waited)}, meestal nodig ongeveer ${years(typical)}` };
}

/** Best chances first; homes with the same chance keep their order. */
export function byChance(listings) {
  const rank = ({ chance }) => (chance ? RANK[chance.level] : UNKNOWN);
  return [...listings].sort((a, b) => rank(a) - rank(b));
}
