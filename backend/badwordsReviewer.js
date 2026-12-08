const fs = require("fs");
const path = require("path");

const badWords = new Set(
  fs
    .readFileSync(path.join(__dirname, "data", "badwords.txt"), "utf8")
    .split(/\r?\n/)
    .map((word) => word.trim().toLowerCase())
    .filter((word) => word.length > 0)
);

const leetMap = {
  "0": "o",
  "1": "i",
  "3": "e",
  "5": "s",
  "7": "t",
  "@": "a",
  "$": "s",
};

function normalizeText(text) {
  return String(text)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[0183457@$]/g, (character) => leetMap[character] ?? character)
    .replace(/[^a-z0-9']+/g, " ")
    .trim();
}

const normalizedBadWords = new Set(
  [...badWords].map((word) =>
    normalizeText(word)
      .replace(/[^a-z0-9]/g, "")
      .replace(/(.)\1+/g, "$1")
  ).filter((word) => word.length > 0)
);

function containsBadWords(text) {
  if (typeof text !== "string") return false;

  const normalized = normalizeText(text);
  const words = normalized.split(/[^a-z0-9']+/);
  if (words.some((word) => badWords.has(word) || normalizedBadWords.has(word))) {
    return true;
  }

  const compact = normalized
    .replace(/[^a-z0-9]/g, "")
    .replace(/(.)\1+/g, "$1");
  const compactVariants = [
    compact,
    compact.replace(/4/g, "a"),
    compact.replace(/4/g, "u"),
  ];

  return [...normalizedBadWords].some((word) => compactVariants.some((candidate) =>
    word.length <= 3
      ? candidate === word
      : candidate.includes(word)
  ));
}

module.exports = containsBadWords;
