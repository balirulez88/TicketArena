import { describe, expect, test } from "vitest";
import en from "../../../messages/en.json";
import hu from "../../../messages/hu.json";

type Tree = { readonly [key: string]: string | Tree };

/** Every text of a message tree by its dotted key, e.g. `Site.events`. */
function textsOf(tree: Tree, prefix = ""): Map<string, string> {
  return new Map(
    Object.entries(tree).flatMap(([key, value]) =>
      typeof value === "string"
        ? [[`${prefix}${key}`, value] as const]
        : [...textsOf(value, `${prefix}${key}.`)],
    ),
  );
}

/** The ICU arguments and rich-text tags a text uses: a translation must pass the same ones. */
function argumentsOf(text: string): string[] {
  const names = [...text.matchAll(/\{(\w+)/g), ...text.matchAll(/<(\w+)>/g)].map(
    (match) => match[0],
  );
  return [...new Set(names)].sort();
}

/** Texts that read the same in both languages: the brand and each language's own name. */
const SAME_IN_BOTH = [
  "Metadata.title",
  "Site.brand",
  "Home.title",
  "LanguageSwitch.en",
  "LanguageSwitch.hu",
];

const english = textsOf(en);
const hungarian = textsOf(hu);

describe("the Hungarian message file", () => {
  test("has every key the English file has, and no other", () => {
    expect([...hungarian.keys()].sort()).toEqual([...english.keys()].sort());
  });

  test("translates every text except the brand and the language names", () => {
    const untranslated = [...english].filter(
      ([key, text]) => hungarian.get(key) === text && !SAME_IN_BOTH.includes(key),
    );

    expect(untranslated.map(([key]) => key)).toEqual([]);
  });

  test("passes each text the same arguments and markup as English", () => {
    for (const [key, text] of english) {
      expect(argumentsOf(hungarian.get(key) ?? ""), key).toEqual(argumentsOf(text));
    }
  });
});
