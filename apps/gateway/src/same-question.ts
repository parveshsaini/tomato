import { longestText } from "@tomato/shared/embedder";

/**
 * Whether a message may match one in other words. Only a short question may. In an instruction, such
 * as "Translate our refund policy", every word can matter, and long texts can hide a difference.
 */
export function isShortQuestion(text: string) {
  return text.length <= longestText && /\?["')\s]*$/.test(text);
}

/**
 * Words that turn an answer around, or change it. Models that compare meanings often miss them. Each
 * line is one fact, in English and in Hindi with Latin letters.
 */
const factWords = Object.entries({
  not: "not no non never none nor neither without unless cannot nahi nahin mat bina",
  before: "before until till pehle",
  after: "after since once baad",
  within: "within during",
  above: "above over exceed exceeds",
  below: "below under",
  most: "more most maximum max highest zyada",
  least: "less least fewer fewest minimum min lowest kam",
  all: "all every everything everyone always each both sab",
  some: "some something someone sometimes",
  only: "only just sirf",
  // "Have to" becomes one of these below. What someone must do isn't what they may do.
  must: "must need needs require requires required mandatory zaroori",
  from: "from",
  will: "will shall going",
  today: "today tonight aaj",
  tomorrow: "tomorrow",
  yesterday: "yesterday",
  kal: "kal",
  half: "half",
  double: "double twice",
  "0": "zero",
  "1": "one ek",
  // Not the Hindi "do", because in English it begins half of all questions.
  "2": "two",
  "3": "three teen",
  "4": "four char",
  "5": "five paanch",
  "6": "six",
  "7": "seven",
  "8": "eight",
  "9": "nine",
  "10": "ten",
  "100": "hundred sau",
  "1000": "thousand hazaar",
  "100000": "lakh",
}).flatMap(([fact, words]) => words.split(" ").map((word) => [word, fact] as const));

const factOf = new Map(factWords);

/** Words that say little about what a question is about. Paraphrases move and swap them freely. */
const smallWords = new Set(
  `a an the this that these those my your our i me we us you it its s is are am be was were do does
  did can could may might would to of in on at for with by and or if so there here what which who
  whom how when where why get have has please way possible kya hai ka ki ke ko se main`.split(
    /\s+/,
  ),
);

/**
 * Whether two questions can mean the same. If not, they don't, however similar they look. If so, they
 * may still be different, and a model has to decide.
 */
export function mayMeanTheSame(a: string, b: string) {
  const [one, other] = [readWords(a), readWords(b)];
  const names = new Set([...findNames(a), ...findNames(b)]);
  return (
    readFacts(one, names) === readFacts(other, names) &&
    !differInOneWord(one, other) &&
    !swapOneMeaning(one, other) &&
    shareWordsInOrder(one, other)
  );
}

/**
 * The same sentence with one other word: "Is the invoice paid?" and "Is the invoice payable?". Then
 * that word is the point of the question. People who say the same in their own words change more.
 */
function differInOneWord(one: string[], other: string[]) {
  const [short, long] = one.length < other.length ? [one, other] : [other, one];
  if (long.length - short.length > 1) return false;
  const start = long.findIndex((word, i) => word !== short[i]);
  if (start === -1) return false;
  const rest = long.length - start - 1;
  return long.slice(start + 1).join(" ") === short.slice(short.length - rest).join(" ");
}

/**
 * The same, with other small words around it: "How many days do I have left?" and "How many days have
 * I taken?". This also turns down "delete" for "remove", but a list of all such pairs has no end.
 */
function swapOneMeaning(one: string[], other: string[]) {
  const [first, second] = [readMeanings(one), readMeanings(other)];
  const missing = (words: string[], others: string[]) =>
    words.filter((word) => !others.includes(word)).length;
  return missing(first, second) === 1 && missing(second, first) === 1;
}

/** "Is the driver waiting for me?" and "Am I waiting for the driver?" have the same words. */
function shareWordsInOrder(one: string[], other: string[]) {
  const [first, second] = [readMeanings(one), readMeanings(other)];
  const shared = (words: string[], others: string[]) =>
    words.filter((word) => others.includes(word)).join(" ");
  return shared(first, second) === shared(second, first);
}

/**
 * Without the small words, and only how the others begin, so that "delay" and "delayed" are one. So
 * are "above" and "over", because they are the same fact.
 */
function readMeanings(words: string[]) {
  return words
    .filter((word) => !smallWords.has(word))
    .map((word) => factOf.get(word) ?? word.slice(0, 5));
}

/**
 * What a question names, in order: numbers and what they count, names, and words such as "not",
 * "before" and "only".
 */
function readFacts(words: string[], names: Set<string>) {
  return words
    .flatMap((word, i) => {
      const fact = factOf.get(word) ?? word;
      // With what comes after it. 24 hours aren't 24 days.
      if (/\d/.test(fact)) return [`${fact} ${words[i + 1] ?? ""}`];
      return factOf.has(word) || names.has(word) ? [fact] : [];
    })
    .join(", ");
}

/** In small letters. A number keeps its sign, its currency and what is attached to it: ₹1,299.50. */
function readWords(text: string) {
  return (
    text
      .toLowerCase()
      .replace(/n['’]t\b/g, " not")
      .replace(/\bha(ve|s|d) to\b/g, "must")
      .match(/[\p{Sc}+-]*\p{N}[\p{L}\p{N}.,:/-]*(?<![.,:/-])%?|[\p{L}\p{M}]+/gu) ?? []
  );
}

/** Words with a capital letter that don't begin a sentence. "I" is no name. */
function findNames(text: string) {
  const inside = text.matchAll(/(?<![.?!:]\s*|^\s*|[\p{L}\p{N}])\p{Lu}[\p{L}\p{M}]*/gu);
  return [...inside].map(([name]) => name.toLowerCase()).filter((name) => name !== "i");
}
