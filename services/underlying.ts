/**
 * Expected points from underlying numbers: what a player's minutes, expected
 * goals and assists, defensive work and saves are worth against each opponent
 * to come. This is what the bot's own team uses beyond the next gameweek,
 * where there are no published predictions.
 *
 * Everything comes from FPL's own match-by-match stats. Recent matches count
 * more, small samples are pulled towards what is normal for the position, and
 * each club's attack and defence are rated on expected goals, allowing for
 * who they played. Pure functions; test/underlying.test.ts covers them.
 */

import type { BootstrapPlayer, PlayerMatchStats, SeasonFixture } from "@/lib/fpl/types";

/** Matches after which a result counts half as much: form for clubs and players moves slowly, line-ups quickly. */
const QUALITY_HALF_LIFE = 10;
const MINUTES_HALF_LIFE = 3;
/** How much evidence the typical player or club is worth, in matches. */
const PLAYER_PRIOR = 4;
const CLUB_PRIOR = 4;
const HOME_ADVANTAGE = 1.1;

const GOAL_POINTS = [0, 10, 6, 5, 4];
const CLEAN_SHEET_POINTS = [0, 4, 4, 1, 0];
/** Defensive contributions needed for the two extra points. */
const DEFENSIVE_TARGET = [0, Infinity, 10, 12, 12];

const weightFor = (age: number, halfLife: number) => 0.5 ** (age / halfLife);

/** One gameweek's stats by player id. */
export type GameweekStats = Map<number, PlayerMatchStats>;

export interface ClubRating {
  /** 1 is an average club; above 1 scores more, or concedes more. */
  attack: number;
  defence: number;
}

export interface Ratings {
  clubs: Map<number, ClubRating>;
  /** Expected goals by an average side in an average match. */
  goals: number;
}

type Played = Pick<SeasonFixture, "id" | "event" | "team_h" | "team_a">;
type Player = Pick<BootstrapPlayer, "id" | "team" | "element_type">;

/**
 * Which club each player turned out for in each gameweek. FPL only says where
 * he is now, so for someone who has moved it is the club that all his other
 * matches have in common; left out when that can't be told.
 */
export function clubsAtTheTime(players: Pick<Player, "id" | "team">[], stats: Map<number, GameweekStats>, fixtures: Played[]): Map<string, number> {
  const byId = new Map(fixtures.map((f) => [f.id, f]));
  const clubs = new Map<string, number>();
  for (const p of players) {
    const elsewhere: Array<{ gw: number; sides: number[] }> = [];
    for (const [gw, week] of stats) {
      const s = week.get(p.id);
      if (!s) continue;
      const sides = s.fixtures.flatMap((id) => (byId.has(id) ? [byId.get(id)!.team_h, byId.get(id)!.team_a] : []));
      if (sides.length === 0 || sides.includes(p.team)) clubs.set(`${gw}:${p.id}`, p.team);
      else elsewhere.push({ gw, sides });
    }
    if (elsewhere.length < 2) continue;
    const common = elsewhere[0].sides.filter((club) => elsewhere.every((e) => e.sides.includes(club)));
    if (common.length === 1) for (const { gw } of elsewhere) clubs.set(`${gw}:${p.id}`, common[0]);
  }
  return clubs;
}

/** Rate every club on the expected goals it made and allowed, allowing for its opponents. */
export function rateClubs(players: Pick<Player, "id" | "team">[], stats: Map<number, GameweekStats>, fixtures: Played[], asOf: number): Ratings {
  const clubOf = clubsAtTheTime(players, stats, fixtures);
  const load = new Map<string, number>();
  for (const f of fixtures) for (const club of [f.team_h, f.team_a]) load.set(`${f.event}:${club}`, (load.get(`${f.event}:${club}`) ?? 0) + 1);
  const made = new Map<string, number>();
  for (const [gw, week] of stats) {
    for (const [id, s] of week) {
      const club = clubOf.get(`${gw}:${id}`);
      if (club === undefined) continue;
      const key = `${gw}:${club}`;
      // Real goals say a little that expected goals don't. A double gameweek's are shared between its matches.
      made.set(key, (made.get(key) ?? 0) + (0.8 * s.xG + 0.2 * s.goals) / (load.get(key) ?? 1));
    }
  }
  const matches = fixtures
    .filter((f) => f.event !== null && f.event < asOf && stats.has(f.event))
    .flatMap((f) => {
      const weight = weightFor(asOf - f.event!, QUALITY_HALF_LIFE);
      const goals = (club: number) => made.get(`${f.event}:${club}`) ?? 0;
      return [
        { club: f.team_h, opponent: f.team_a, goals: goals(f.team_h), venue: HOME_ADVANTAGE, weight },
        { club: f.team_a, opponent: f.team_h, goals: goals(f.team_a), venue: 1 / HOME_ADVANTAGE, weight },
      ];
    });
  const totalWeight = matches.reduce((sum, m) => sum + m.weight, 0);
  const average = totalWeight > 0 ? matches.reduce((sum, m) => sum + m.goals * m.weight, 0) / totalWeight : 1.4;

  const ids = [...new Set(fixtures.flatMap((f) => [f.team_h, f.team_a]))];
  let clubs = new Map<number, ClubRating>(ids.map((id) => [id, { attack: 1, defence: 1 }]));
  for (let round = 0; round < 10; round++) {
    const rate = (id: number, own: "club" | "opponent", against: keyof ClubRating) => {
      let goals = CLUB_PRIOR * average;
      let expected = CLUB_PRIOR * average;
      for (const m of matches) {
        if (m[own] !== id) continue;
        goals += m.goals * m.weight;
        expected += average * m.venue * clubs.get(own === "club" ? m.opponent : m.club)![against] * m.weight;
      }
      return goals / expected;
    };
    clubs = new Map(ids.map((id) => [id, { attack: rate(id, "club", "defence"), defence: rate(id, "opponent", "attack") }]));
  }
  return { clubs, goals: average };
}

/** How likely a player is to play, and how much. */
export interface MinutesForecast {
  start: number;
  /** Chance of the full 60 minutes that appearance and clean-sheet points need. */
  sixty: number;
  play: number;
  minutes: number;
}

export interface PlayerProfile {
  id: number;
  type: number;
  club: number;
  minutes: MinutesForecast;
  /** Per 90 minutes against an average opponent. */
  goals: number;
  assists: number;
  saves: number;
  bonus: number;
  cards: number;
  /** Chance of the two defensive points in a full match. */
  defensive: number;
}

interface Totals {
  nineties: number;
  xG: number;
  xA: number;
  goals: number;
  assists: number;
  saves: number;
  bonus: number;
  cards: number;
  full: number;
  defensive: number;
}

const emptyTotals = (): Totals => ({ nineties: 0, xG: 0, xA: 0, goals: 0, assists: 0, saves: 0, bonus: 0, cards: 0, full: 0, defensive: 0 });

/**
 * Each player's profile from matches before gameweek `asOf`. `startChance`
 * can bring in a published chance of starting, which knows about team news.
 */
export function buildProfiles(
  players: Player[],
  stats: Map<number, GameweekStats>,
  fixtures: Played[],
  ratings: Ratings,
  asOf: number,
  startChance: (id: number) => number | null = () => null
): Map<number, PlayerProfile> {
  const byId = new Map(fixtures.map((f) => [f.id, f]));
  const clubOf = clubsAtTheTime(players, stats, fixtures);
  const played = new Set(fixtures.flatMap((f) => [`${f.event}:${f.team_h}`, `${f.event}:${f.team_a}`]));
  const gameweeks = [...stats.keys()].filter((gw) => gw < asOf).sort((a, b) => b - a);

  const byPosition = [0, 1, 2, 3, 4].map(emptyTotals);
  const own = new Map<number, Totals>();
  for (const p of players) {
    const t = emptyTotals();
    for (const gw of gameweeks) {
      const s = stats.get(gw)!.get(p.id);
      if (!s || s.minutes === 0) continue;
      const w = weightFor(asOf - gw, QUALITY_HALF_LIFE);
      const { ease, pressure } = opposition(s, clubOf.get(`${gw}:${p.id}`), byId, ratings);
      t.nineties += (w * s.minutes) / 90;
      t.xG += (w * s.xG) / ease;
      t.xA += (w * s.xA) / ease;
      t.goals += (w * s.goals) / ease;
      t.assists += (w * s.assists) / ease;
      t.saves += (w * s.saves) / pressure;
      t.bonus += w * s.bonus;
      t.cards += w * (s.yellows + 3 * s.reds);
      const matches = Math.max(1, s.fixtures.length);
      if (s.minutes / matches >= 60) {
        t.full += w;
        if (s.defensive / matches >= DEFENSIVE_TARGET[p.element_type]) t.defensive += w;
      }
    }
    own.set(p.id, t);
    const all = byPosition[p.element_type];
    for (const key of Object.keys(t) as Array<keyof Totals>) all[key] += t[key];
  }

  const everyone = byPosition.reduce((sum, t) => ({ ...sum, xA: sum.xA + t.xA, assists: sum.assists + t.assists }), emptyTotals());
  // FPL gives assists for rebounds and penalties won, which expected assists leave out.
  const assistFactor = everyone.xA > 0 ? everyone.assists / everyone.xA : 1;

  return new Map(
    players.map((p) => {
      const t = own.get(p.id)!;
      const typical = byPosition[p.element_type];
      const per90 = (key: "xG" | "xA" | "saves" | "bonus" | "cards") => {
        const usual = typical.nineties > 0 ? typical[key] / typical.nineties : 0;
        return (t[key] + PLAYER_PRIOR * usual) / (t.nineties + PLAYER_PRIOR);
      };
      // Finishing is mostly luck over half a season: trust it only a little.
      const finishing = (t.goals + 12) / (t.xG + 12);
      const usualDefensive = typical.full > 0 ? typical.defensive / typical.full : 0;
      return [
        p.id,
        {
          id: p.id,
          type: p.element_type,
          club: p.team,
          minutes: forecastMinutes(
            // A gameweek without a match says nothing about his place.
            gameweeks.filter((gw) => stats.get(gw)!.has(p.id) || played.has(`${gw}:${p.team}`)).map((gw) => stats.get(gw)!.get(p.id)),
            startChance(p.id)
          ),
          goals: per90("xG") * finishing,
          assists: per90("xA") * assistFactor,
          saves: per90("saves"),
          bonus: per90("bonus"),
          cards: per90("cards"),
          defensive: (t.defensive + PLAYER_PRIOR * usualDefensive) / (t.full + PLAYER_PRIOR),
        },
      ];
    })
  );
}

/**
 * How easy a player's opponents made it to score, and how much they made his
 * goalkeeper do; 1 is average. A goal threat shown against a mean defence is
 * worth more than one against a leaky one.
 */
function opposition(s: PlayerMatchStats, club: number | undefined, fixtures: Map<number, Played>, ratings: Ratings): { ease: number; pressure: number } {
  let ease = 0;
  let pressure = 0;
  let matches = 0;
  for (const id of s.fixtures) {
    const f = fixtures.get(id);
    if (!f || club === undefined) continue;
    const home = f.team_h === club;
    const rival = ratings.clubs.get(home ? f.team_a : f.team_h);
    if (!rival) continue;
    const venue = home ? HOME_ADVANTAGE : 1 / HOME_ADVANTAGE;
    ease += rival.defence * venue;
    pressure += rival.attack / venue;
    matches++;
  }
  return matches > 0 ? { ease: ease / matches, pressure: pressure / matches } : { ease: 1, pressure: 1 };
}

/** From a player's matches, latest first. A published start chance counts as much as the recent line-ups do. */
export function forecastMinutes(matches: Array<PlayerMatchStats | undefined>, startChance: number | null): MinutesForecast {
  let weight = 0;
  let starts = 0;
  let cameos = 0;
  let sixties = 0;
  let startMinutes = 0;
  matches.forEach((s, age) => {
    const w = weightFor(age, MINUTES_HALF_LIFE);
    weight += w;
    if (!s || s.minutes === 0) return;
    const minutes = s.minutes / Math.max(1, s.fixtures.length);
    if (s.starts > 0) {
      starts += w;
      startMinutes += w * minutes;
      if (minutes >= 60) sixties += w;
    } else cameos += w;
  });
  const recent = weight > 0 ? starts / weight : 0;
  const start = startChance === null ? recent : (recent + startChance) / 2;
  // Two typical starts, so one early substitution doesn't define a player.
  const sixtyIfStarted = (sixties + 2 * 0.88) / (starts + 2);
  const minutesIfStarted = (startMinutes + 2 * 80) / (starts + 2);
  const cameo = (1 - start) * (weight - starts > 0 ? cameos / (weight - starts) : 0);
  return { start, sixty: start * sixtyIfStarted, play: start + cameo, minutes: start * minutesIfStarted + cameo * 20 };
}

export interface MatchForecast {
  points: number;
  /** Standard deviation of the points from goals and assists: how explosive the player is. */
  swing: number;
}

/** Expected points for one player in one match. */
export function forecastMatch(p: PlayerProfile, match: { opponent: number; home: boolean }, ratings: Ratings): MatchForecast {
  const rival = ratings.clubs.get(match.opponent) ?? { attack: 1, defence: 1 };
  const club = ratings.clubs.get(p.club) ?? { attack: 1, defence: 1 };
  const venue = match.home ? HOME_ADVANTAGE : 1 / HOME_ADVANTAGE;
  const share = p.minutes.minutes / 90;
  const conceded = ratings.goals * club.defence * rival.attack / venue;

  const goals = p.goals * share * rival.defence * venue;
  const assists = p.assists * share * rival.defence * venue;
  let points = p.minutes.play + p.minutes.sixty;
  points += goals * GOAL_POINTS[p.type] + assists * 3;
  points += p.minutes.sixty * Math.exp(-conceded) * CLEAN_SHEET_POINTS[p.type];
  if (p.type <= 2) points -= p.minutes.sixty * (conceded / 2 - (1 - Math.exp(-2 * conceded)) / 4);
  if (p.type === 1) points += (p.saves * share * (rival.attack / venue)) / 3.6;
  points += p.minutes.sixty * p.defensive * 2;
  points += p.bonus * share - p.cards * share;
  return { points, swing: Math.sqrt(goals * GOAL_POINTS[p.type] ** 2 + assists * 9) };
}

/** The bottom half on underlying numbers: attack against defence, worst chances first. */
export function weakerClubs(ratings: Ratings): Set<number> {
  const strength = (c: ClubRating) => c.attack / c.defence;
  const ranked = [...ratings.clubs].sort(([, a], [, b]) => strength(a) - strength(b));
  return new Set(ranked.slice(0, Math.floor(ranked.length / 2)).map(([id]) => id));
}

/** Each player's expected points in each of the `weeks` gameweeks from `nextGameweek`: none in a blank, two matches' worth in a double. */
export function forecastPlayers(input: {
  players: Player[];
  stats: Map<number, GameweekStats>;
  fixtures: Played[];
  nextGameweek: number;
  weeks: number;
  startChance?: (id: number) => number | null;
}): { players: Map<number, MatchForecast[]>; weaker: Set<number> } {
  const { players, stats, fixtures, nextGameweek, weeks } = input;
  const ratings = rateClubs(players, stats, fixtures, nextGameweek);
  const profiles = buildProfiles(players, stats, fixtures, ratings, nextGameweek, input.startChance);
  const forecasts = new Map(
    players.map((p): [number, MatchForecast[]] => [
      p.id,
      Array.from({ length: weeks }, (_, week) => {
        const matches = fixtures
          .filter((f) => f.event === nextGameweek + week && (f.team_h === p.team || f.team_a === p.team))
          .map((f) => forecastMatch(profiles.get(p.id)!, { opponent: f.team_h === p.team ? f.team_a : f.team_h, home: f.team_h === p.team }, ratings));
        return { points: matches.reduce((sum, m) => sum + m.points, 0), swing: Math.hypot(...matches.map((m) => m.swing)) };
      }),
    ])
  );
  return { players: forecasts, weaker: weakerClubs(ratings) };
}
