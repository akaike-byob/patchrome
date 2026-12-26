import { z } from "zod";
import { CommandError } from "./protocol.ts";

// What the daemon answers, as the library's methods return it. Each reply is checked, because the daemon can be from
// another release than the library that asks.

const openedTabSchema = z.object({ id: z.string(), url: z.string() });

const tabStateSchema = z.object({
  tab: z.string(),
  url: z.string(),
  // Missing while a dialog is open: the page answers nothing then.
  title: z.string().optional(),
  dialog: z.object({ type: z.string(), message: z.string(), defaultValue: z.string() }).optional(),
  // Tabs that a page opened since the session's last reply. They do not become the current tab.
  opened: z.array(openedTabSchema).default([]),
});

export const replySchemas = {
  tabState: tabStateSchema,
  waited: tabStateSchema.extend({ waitedMs: z.number() }),
  paused: z.object({ waitedMs: z.number() }),
  selected: tabStateSchema.extend({ selected: z.array(z.object({ label: z.string(), value: z.string() })) }),
  uploaded: tabStateSchema.extend({
    files: z.array(z.object({ path: z.string(), bytes: z.number(), isOutsideWorkingDir: z.boolean() })),
  }),
  downloaded: z.object({ path: z.string(), bytes: z.number(), source: z.string() }),
  snapshot: z
    .object({
      snapshot: z.string(),
      url: z.string(),
      title: z.string(),
      refCount: z.number(),
      viewport: z.object({ abovePx: z.number(), belowPx: z.number() }).optional(),
    })
    .transform(({ snapshot, ...page }) => ({ text: snapshot, ...page })),
  pasted: tabStateSchema.extend({
    bytes: z.number(),
    // Table cells in the HTML, when it has a table.
    cells: z.number().optional(),
    clipboard: z.enum(["restored", "newer_copy_kept", "not_restored"]),
  }),
  text: z.object({ text: z.string() }),
  evaluated: z.object({ value: z.unknown() }),
  screenshot: z.object({ path: z.string(), url: z.string() }),
  tabs: z.object({
    tabs: z.array(z.object({ id: z.string(), session: z.string(), url: z.string(), isCurrent: z.boolean() })),
  }),
  closedTab: z.object({ tab: z.string() }),
};

export type OpenedTab = z.infer<typeof openedTabSchema>;
export type TabState = z.infer<typeof tabStateSchema>;
export type WaitedTabState = z.infer<typeof replySchemas.waited>;
export type SelectedOptions = z.infer<typeof replySchemas.selected>;
export type UploadedFiles = z.infer<typeof replySchemas.uploaded>;
export type PastedContent = z.infer<typeof replySchemas.pasted>;
export type DownloadedFile = z.infer<typeof replySchemas.downloaded>;
export type PageSnapshot = z.infer<typeof replySchemas.snapshot>;
export type SavedScreenshot = z.infer<typeof replySchemas.screenshot>;
export type SessionTab = z.infer<typeof replySchemas.tabs>["tabs"][number];

export function parseReply<T extends z.ZodType>(schema: T, reply: unknown, command: string): z.infer<T> {
  const parsed = schema.safeParse(reply);
  if (parsed.success) return parsed.data;
  const where = parsed.error.issues[0]?.path.join(".") ?? "";
  throw new CommandError(
    "daemon_outdated",
    `the daemon answered ${command} in a form this patchrome does not know${where === "" ? "" : `, at ${where}`}`,
    "the daemon is from another release: run `patchrome daemon stop` when no agent is browsing",
  );
}

// A field is null when its element or attribute is missing, and a list with `all: true`.
export type ExtractedValue = string | null | string[];

interface FieldSource {
  // Without a selector the row element itself.
  selector?: string;
  attr?: string;
}

// A row type that leaves out null would promise an element every page has, so the compiler asks for it here.
type FieldFor<Value> = Value extends string[]
  ? FieldSource & { all: true }
  : null extends Value
    ? string | (FieldSource & { all?: false })
    : "a missing element gives null: type this field as string | null";

export interface RowSchema<Row> {
  // CSS selector of one row. Without it the page, or the element given, is the only row.
  rows?: string;
  fields: { [Name in keyof Row]-?: [Row[Name]] extends [string[]] ? FieldFor<string[]> : FieldFor<Row[Name]> };
  limit?: number;
}

// What every row schema has in common, whatever its row type.
export interface AnyRowSchema {
  rows?: string;
  fields: Record<string, string | (FieldSource & { all?: boolean })>;
  limit?: number;
}

// Each field holds what its row type says: a list for `all: true`, else text or null.
export function parseRows(schema: AnyRowSchema, reply: unknown): Array<Record<string, ExtractedValue>> {
  const row = Object.fromEntries(
    Object.entries(schema.fields).map(([name, field]): [string, z.ZodType<ExtractedValue>] => [
      name,
      typeof field === "object" && field.all === true ? z.array(z.string()) : z.string().nullable(),
    ]),
  );
  return parseReply(z.object({ rows: z.array(z.object(row)) }), reply, "extract").rows;
}
