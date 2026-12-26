import { z } from "zod";
import { CommandError } from "./protocol.ts";
import { parseRef } from "./refs.ts";
import type { AriaRole } from "./targets.ts";
import { parseInput } from "./validate.ts";
import type { LoadState } from "./wait.ts";

// How a script names an element: a ref string from the latest snapshot, or an object that finds it again on every
// run. The object forms match the CLI's --role, --text, --label and --selector, and each takes one kind only.

interface ElementPlace {
  // Which match to take, from 0. Without it, the first.
  nth?: number;
  // CSS selector of the iframe to look in.
  frame?: string;
}

export interface RoleElement extends ElementPlace {
  role: AriaRole;
  name?: string;
  exact?: boolean;
  text?: never;
  label?: never;
  selector?: never;
}

export interface TextElement extends ElementPlace {
  text: string;
  exact?: boolean;
  role?: never;
  name?: never;
  label?: never;
  selector?: never;
}

export interface LabelElement extends ElementPlace {
  label: string;
  exact?: boolean;
  role?: never;
  name?: never;
  text?: never;
  selector?: never;
}

export interface SelectorElement extends ElementPlace {
  selector: string;
  exact?: never;
  role?: never;
  name?: never;
  text?: never;
  label?: never;
}

export type ElementByLocator = RoleElement | TextElement | LabelElement | SelectorElement;
export type PageElement = string | ElementByLocator;

export type PageCondition =
  | { url: string; title?: never; load?: never }
  | { title: string; url?: never; load?: never }
  | { load: LoadState; url?: never; title?: never };
export type WaitCondition = ElementByLocator | PageCondition;

const elementKinds = ["role", "text", "label", "selector"] as const;
const place = { nth: z.int().nonnegative().optional(), frame: z.string().optional() };
const exact = z.boolean().optional();
// The daemon knows which roles exist and lists them when one is wrong.
const elementSchemas = {
  role: z.strictObject({ role: z.string(), name: z.string().optional(), exact, ...place }),
  text: z.strictObject({ text: z.string(), exact, ...place }),
  label: z.strictObject({ label: z.string(), exact, ...place }),
  selector: z.strictObject({ selector: z.string(), ...place }),
};
const elementHint = `an element is a ref such as "@e12", { role, name }, { text }, { label } or { selector }`;

// Values go in as --flag=value, so one that starts with a dash stays a value. A script without types gets the
// same refusals as one with them.
export function elementFlags(element: PageElement): string[] {
  if (typeof element === "string") return [`--ref=${parseRef(element)}`];
  const given = elementKinds.filter((kind) => element[kind] !== undefined);
  const [kind] = given;
  if (kind === undefined || given.length > 1)
    throw new CommandError(
      "bad_args",
      kind === undefined ? "the element names nothing to find" : `the element has ${given.join(" and ")}; give one`,
      elementHint,
    );
  const named = Object.fromEntries(Object.entries(element).filter(([, value]) => value !== undefined));
  return Object.entries(parseInput(elementSchemas[kind], named, "element", elementHint)).flatMap(([flag, value]) =>
    typeof value === "boolean" ? (value ? [`--${flag}`] : []) : [`--${flag}=${String(value)}`],
  );
}

// The daemon knows the load states, and refuses two conditions at once.
const pageConditionSchema = z.strictObject({
  url: z.string().optional(),
  title: z.string().optional(),
  load: z.string().optional(),
});

function isAboutPage(condition: WaitCondition): condition is PageCondition {
  return typeof condition === "object" && ["url", "title", "load"].some((name) => Object.hasOwn(condition, name));
}

export function conditionFlags(condition: WaitCondition): string[] {
  if (!isAboutPage(condition)) return elementFlags(condition);
  const page = parseInput(
    pageConditionSchema,
    condition,
    "condition",
    "wait for an element, { url }, { title } or { load }",
  );
  return Object.entries(page).flatMap(([name, value]) => (value === undefined ? [] : [`--${name}=${value}`]));
}
