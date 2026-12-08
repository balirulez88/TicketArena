import { describe, expect, test } from "vitest";
import en from "../../messages/en.json";
import hu from "../../messages/hu.json";
import { mergeMessages, messagesFor } from "./messages";
import { routing } from "./routing";

type Tree = { readonly [key: string]: string | Tree };

/** Every leaf key of a message tree as a dotted path, e.g. `Site.events`. */
function keysOf(tree: Tree, prefix = ""): string[] {
  return Object.entries(tree).flatMap(([key, value]) =>
    typeof value === "string" ? [`${prefix}${key}`] : keysOf(value, `${prefix}${key}.`),
  );
}

describe("locales", () => {
  test("the public pages are served in English (the default) and Hungarian only", () => {
    expect(routing.locales).toEqual(["en", "hu"]);
    expect(routing.defaultLocale).toBe("en");
  });
});

describe("message files", () => {
  test("hu has no key that en lacks, so English stays the complete set", () => {
    const english = new Set(keysOf(en));

    expect(keysOf(hu).filter((key) => !english.has(key))).toEqual([]);
  });

  test("English is served as written", () => {
    expect(messagesFor("en")).toEqual(en);
  });

  test("Hungarian has every English key, so no page fails on a missing translation", () => {
    expect(keysOf(messagesFor("hu")).sort()).toEqual(keysOf(en).sort());
  });
});

describe("mergeMessages", () => {
  test("a key missing from the translation falls back to the base text, nested keys included", () => {
    const base = { Site: { events: "Events", footer: "Footer" }, Home: { title: "Home" } };
    const translation = { Site: { events: "Események" } };

    expect(mergeMessages(base, translation)).toEqual({
      Site: { events: "Események", footer: "Footer" },
      Home: { title: "Home" },
    });
  });

  test("a translated text replaces the base text", () => {
    expect(mergeMessages({ Home: { title: "Home" } }, { Home: { title: "Kezdőlap" } })).toEqual({
      Home: { title: "Kezdőlap" },
    });
  });
});
