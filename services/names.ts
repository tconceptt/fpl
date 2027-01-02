/**
 * Who an unclear name means, decided by how close it sounds, not by a model:
 * misspellings, and Amharic names typed in English letters or the reverse.
 * Both sides are reduced to a rough spelling of their sounds and compared
 * letter by letter. Anything that isn't close matches nobody, because a wrong
 * guess is worse than "no such manager".
 */

/** At most this many people for one unclear name. */
export const MAX_NAME_GUESSES = 3;
/** 1 is the same sound throughout. One wrong consonant in a five-letter word scores exactly 0.8 and is refused. */
const CLOSE_ENOUGH = 0.8;
/** Scores this near the best count as equally good. */
const TIE = 0.03;
const MIN_LETTERS = 3;

// Ethiopic letters come in rows of eight: one consonant, then its vowels in a fixed order.
const ETHIOPIC_START = 0x1200;
const CONSONANTS = [
  "h", "l", "h", "m", "s", "r", "s", "sh", "k", "kw", "k", "kw", "b", "v", "t", "ch", "h", "hw", "n", "ny", "", "k", "kw", "h", "hw", "w", "",
  "z", "zh", "y", "d", "d", "j", "g", "gw", "g", "t", "ch", "p", "ts", "ts", "f", "p",
];
const VOWELS = ["e", "u", "i", "a", "e", "", "o", "wa"];
/** Rows whose letter carries only a vowel, where the first form is "a" and the sixth "i". */
const VOWEL_VOWELS = ["a", "u", "i", "a", "e", "i", "o", "a"];

function toLatin(text: string): string {
  return [...text]
    .map((ch) => {
      const offset = ch.codePointAt(0)! - ETHIOPIC_START;
      const consonant = CONSONANTS[offset >> 3];
      if (offset < 0 || consonant === undefined) return ch;
      return consonant === "" ? VOWEL_VOWELS[offset & 7] : consonant + VOWELS[offset & 7];
    })
    .join("");
}

/** A rough phonetic spelling: "Qeddus" and "kedus" both come out as "kedus". */
export function soundOf(text: string): string {
  return toLatin(text)
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/gn(?=[aeiou])/g, "ny")
    .replace(/th/g, "t")
    .replace(/ph/g, "f")
    .replace(/t[sz]/g, "s")
    .replace(/ij|y/g, "i")
    .replace(/q|ck|c(?!h)/g, "k")
    .replace(/x/g, "ks")
    .replace(/(.)\1+/g, "$1");
}

const isVowel = (ch: string) => "aeiou".includes(ch);
/** Vowels and spaces vary between spellings of the same name; consonants rarely do. */
const cost = (ch: string) => (isVowel(ch) ? 0.4 : ch === " " ? 0.2 : 1);

/** Edit distance with those costs, counting two neighbouring letters swapped as one mistake. */
function distance(a: string, b: string): number {
  let before: number[] = [];
  let row = [0];
  for (const ch of b) row.push(row[row.length - 1] + cost(ch));
  for (let i = 1; i <= a.length; i++) {
    const x = a[i - 1];
    const next = [row[0] + cost(x)];
    for (let j = 1; j <= b.length; j++) {
      const y = b[j - 1];
      const change = x === y ? 0 : isVowel(x) && isVowel(y) ? 0.4 : 1;
      let least = Math.min(row[j] + cost(x), next[j - 1] + cost(y), row[j - 1] + change);
      if (i > 1 && j > 1 && x === b[j - 2] && a[i - 2] === y) least = Math.min(least, before[j - 2] + 1);
      next.push(least);
    }
    before = row;
    row = next;
  }
  return row[b.length];
}

function firstConsonant(sound: string): string | undefined {
  return [...sound].find((ch) => ch !== " " && !isVowel(ch));
}

/** How alike two sounds (`soundOf`) are, 1 being the same. */
export function similarity(a: string, b: string): number {
  if (Math.min(a.length, b.length) < MIN_LETTERS || firstConsonant(a) !== firstConsonant(b)) return 0;
  return 1 - distance(a, b) / Math.max(a.length, b.length);
}

/** Every run of whole words in a name: "a b c" gives a, a b, a b c, b, b c and c. */
function wordRuns(name: string): string[] {
  const words = name.split(" ");
  return words.flatMap((_, i) => words.slice(i).map((__, j) => words.slice(i, i + j + 1).join(" ")));
}

/**
 * The managers whose name, team name, or some words of either sound close to
 * `query`: usually one, more when several fit equally well, none when nobody
 * is close.
 */
export function closeManagers<T extends { player_name: string; entry_name: string }>(query: string, managers: T[]): T[] {
  const typed = soundOf(query);
  const scored = managers.map((manager) => {
    const names = [manager.player_name, manager.entry_name].map(soundOf);
    return { manager, score: Math.max(...names.flatMap(wordRuns).map((n) => similarity(typed, n))) };
  });
  const best = Math.max(0, ...scored.map((s) => s.score));
  if (best <= CLOSE_ENOUGH + 1e-9) return [];
  return scored.filter((s) => s.score >= best - TIE).map((s) => s.manager);
}
