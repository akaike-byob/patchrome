import { z } from "zod";

// The messages behind remote-ssh.ts, checked on arrival.

const mouseButton = z.enum(["left", "middle", "right"]);
const heldModifiers = z.array(z.enum(["Shift", "Control", "Alt", "Meta"]));
// Where on the page, as a share of its width and height, so the viewer's own size never matters.
const place = { x: z.number().min(0).max(1), y: z.number().min(0).max(1) };

export const viewerInputSchema = z.discriminatedUnion("input", [
  z.object({ input: z.literal("move"), ...place }),
  z.object({
    input: z.literal("down"),
    ...place,
    button: mouseButton,
    clickCount: z.number().int().min(1).max(3),
    held: heldModifiers,
  }),
  z.object({
    input: z.literal("up"),
    ...place,
    button: mouseButton,
    clickCount: z.number().int().min(1).max(3),
    held: heldModifiers,
  }),
  z.object({ input: z.literal("wheel"), ...place, deltaXPx: z.number(), deltaYPx: z.number() }),
  z.object({ input: z.literal("key"), key: z.string().min(1).max(40), held: heldModifiers, isFromMac: z.boolean() }),
  z.object({ input: z.literal("text"), text: z.string().max(1_000_000) }),
  z.object({ input: z.literal("copy"), isCut: z.boolean() }),
  z.object({ input: z.literal("choose"), index: z.number().int().min(0) }),
  z.object({ input: z.literal("goto"), address: z.string().min(1).max(20_000) }),
  z.object({ input: z.literal("back") }),
  z.object({ input: z.literal("forward") }),
  z.object({ input: z.literal("reload") }),
  z.object({
    input: z.literal("answer-dialog"),
    dialogId: z.number(),
    isAccepted: z.boolean(),
    text: z.string().optional(),
  }),
  z.object({ input: z.literal("answer-handoff"), answer: z.enum(["done", "declined"]) }),
  // The viewer drew one picture, so the next may come.
  z.object({ input: z.literal("seen") }),
  // The viewer went behind another tab, or came back. Coming back starts the video over.
  z.object({ input: z.literal("watch"), isWatching: z.boolean() }),
  // The room the viewer has for the page. The page is laid out in it until the viewer closes.
  z.object({
    input: z.literal("size"),
    widthPx: z.number().int().min(200).max(4_000),
    heightPx: z.number().int().min(200).max(4_000),
  }),
  // This viewer can ask the person for a passkey. Without it a request stays hidden.
  z.object({ input: z.literal("can-use-passkeys") }),
  // Without an answer the person turned the request down.
  z.object({
    input: z.literal("answer-passkey"),
    requestId: z.number(),
    answerJson: z.string().max(1_000_000).optional(),
  }),
]);
export type ViewerInput = z.infer<typeof viewerInputSchema>;

export const cursorShapes = ["default", "pointer", "text"] as const;

export const tabUpdateSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("video"),
    dataBase64: z.string(),
    isKey: z.boolean(),
    codec: z.string(),
    // The page's size in its own pixels, whatever detail the video has.
    width: z.number(),
    height: z.number(),
  }),
  // One whole JPEG picture: the sharp one of a page at rest, or every one where video does not work.
  z.object({ kind: z.literal("picture"), dataBase64: z.string(), width: z.number(), height: z.number() }),
  z.object({
    kind: z.literal("state"),
    title: z.string(),
    url: z.string(),
    // The id tells a second dialog from the first when both ask the same.
    dialog: z.object({ id: z.number(), type: z.string(), message: z.string() }).optional(),
    // What the agent asked the person to do in this tab.
    handoffReason: z.string().optional(),
    // Why the person's last navigation failed.
    failure: z.string().optional(),
  }),
  // A site asks for a passkey, or without a request, no longer asks.
  z.object({
    kind: z.literal("passkey"),
    request: z
      .object({ requestId: z.number(), isNew: z.boolean(), origin: z.string(), optionsJson: z.string() })
      .optional(),
  }),
  z.object({ kind: z.literal("loading"), isLoading: z.boolean() }),
  z.object({ kind: z.literal("cursor"), shape: z.enum(cursorShapes) }),
  z.object({ kind: z.literal("copied"), text: z.string() }),
  // The person pressed on a dropdown, whose open list no picture shows.
  z.object({
    kind: z.literal("choices"),
    choices: z.array(z.object({ label: z.string(), isDisabled: z.boolean(), isChosen: z.boolean() })),
    left: z.number(),
    top: z.number(),
    width: z.number(),
  }),
  // The person's click opened another tab.
  z.object({ kind: z.literal("opened"), tab: z.string() }),
]);
export type TabUpdate = z.infer<typeof tabUpdateSchema>;

const remoteTabSchema = z.object({
  profile: z.string(),
  session: z.string(),
  tab: z.string(),
  title: z.string(),
  url: z.string(),
  handoffReason: z.string().optional(),
});
export type RemoteTab = z.infer<typeof remoteTabSchema>;

const viewId = z.string();

export const requestToRemoteSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("list"), id: z.number() }),
  z.object({
    kind: z.literal("view"),
    viewId,
    profile: z.string(),
    session: z.string(),
    tab: z.string(),
  }),
  z.object({ kind: z.literal("input"), viewId, input: viewerInputSchema }),
  z.object({ kind: z.literal("close"), viewId }),
]);
export type RequestToRemote = z.infer<typeof requestToRemoteSchema>;

export const answerFromRemoteSchema = z.discriminatedUnion("kind", [
  // notes name a profile whose tabs could not be read, and why.
  z.object({ kind: z.literal("list"), id: z.number(), tabs: z.array(remoteTabSchema), notes: z.array(z.string()) }),
  z.object({ kind: z.literal("update"), viewId, update: tabUpdateSchema }),
  z.object({ kind: z.literal("ended"), viewId, reason: z.string() }),
]);
export type AnswerFromRemote =
  // The first line, which RemoteConnection reads.
  { kind: "patchrome-remote"; protocolVersion: number; version: string } | z.infer<typeof answerFromRemoteSchema>;
