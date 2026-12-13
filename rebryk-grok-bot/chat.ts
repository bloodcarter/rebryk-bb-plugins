import { createHash, randomUUID } from "node:crypto";
import type {
  BbPluginApi,
  experimental_PluginServerBridgeHost as Host,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { UserError } from "./context";
import { quote, replyText } from "./format";

export const botName = z
  .string()
  .trim()
  .regex(/^[\p{L}\p{N}_ -]{1,48}$/u);
export const accountKey = z.string().regex(/^[\w.+/=-]{16,512}$/);
const session = z.string().regex(/^[\w-]{1,128}$/);
const endpoint = "https://api.cursor.com/v0/grokbot/sessions";
const config = z
  .array(
    z.strictObject({
      name: botName,
      session,
      key: accountKey,
      projectId: z.string().regex(/^proj_[\w-]+$/),
      tools: z.boolean().default(false),
      replaces: z.string().optional(),
    }),
  )
  .max(20);

export function parseChats(value = "") {
  if (!value.trim()) return [];
  const chats = config.parse(JSON.parse(value));
  if (
    new Set(chats.map((c) => c.session)).size !== chats.length ||
    new Set(chats.map((c) => c.name.toLowerCase())).size !== chats.length
  )
    throw new UserError("Use unique Grok Bot sessions and names.");
  return chats.map(({ key, name, ...chat }) => ({
    name,
    key,
    chat,
    model: "bot-" + digest("chat/" + chat.session).slice(0, 24),
  }));
}

type Chat = ReturnType<typeof parseChats>[number];
type Kv = BbPluginApi["storage"]["kv"];
const sequence = z.string().regex(/^\d{1,24}$/);
const tail = z.union([sequence, z.literal("-1")]);
const sessionResponse = z.object({
  id: session,
  name: z.string(),
  latestUpdatedSeq: tail,
  createdAtMs: z.number(),
});
const page = z.object({
  entries: z.array(
    z.object({
      seq: sequence,
      updatedSeq: sequence,
      kind: z.string(),
      role: z.string().optional(),
      text: z.string().optional(),
    }),
  ),
  latestUpdatedSeq: tail,
  turn: z.object({
    idle: z.boolean(),
    inFlight: z.boolean(),
    queued: z.number().int().nonnegative(),
  }),
});
type Entry = z.infer<typeof page>["entries"][number];
interface Progress {
  thread: string;
  cursor: string;
  last: string;
  echo?: { hash: string; until: number };
  recent?: [string, string][];
}

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function echoHash(text: string) {
  return digest(text.trim().replace(/\r\n?/g, "\n").normalize());
}

async function request(
  key: string,
  signal: AbortSignal,
  path: string,
  body?: object,
) {
  const response = await fetch(endpoint + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + key,
      "Content-Type": "application/json",
    },
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new UserError(
      response.status === 401 || response.status === 403
        ? "Update the Grok Bot chat key in plugin settings."
        : "Could not reach the linked Grok Bot chat.",
    );
  }
  return response.json();
}

// The API only has get-or-create. Follow the BDK's empty, recent session
// check. Never import a pre-existing transcript through the Create action.
export async function openSession(
  key: string,
  name: string,
  mode: "create" | "connect",
  signal: AbortSignal,
) {
  const started = Date.now();
  const result = sessionResponse.parse(
    await request(key, signal, "", { name }),
  );
  if (result.name !== name)
    throw new UserError("Check the exact bot name in Grok Bot.");
  if (
    mode === "create" &&
    (result.latestUpdatedSeq !== "-1" || result.createdAtMs < started - 60_000)
  )
    throw new UserError(
      "This bot may already exist. Choose Connect existing bot to import its chat.",
    );
  return result.id;
}

// Changes arrive in update order. Sort each batch in conversation order
// and checkpoint large imports so a failed read can resume.
async function read(bot: Chat, signal: AbortSignal, cursor: string) {
  const rows = new Map<string, Entry>();
  for (let i = 1; ; i++) {
    signal.throwIfAborted();
    const data = page.parse(
      await request(
        bot.key,
        signal,
        "/" + bot.chat.session + "/entries?afterUpdatedSeq=" + cursor,
      ),
    );
    for (const entry of data.entries) {
      if (BigInt(entry.updatedSeq) <= BigInt(cursor))
        throw new Error("Invalid Grok cursor");
      rows.set(entry.seq, entry);
      cursor = entry.updatedSeq;
    }
    const more = BigInt(cursor) < BigInt(data.latestUpdatedSeq);
    if (more && !data.entries.length) throw new Error("Incomplete Grok page");
    if (!more || rows.size >= 500 || i === 10) {
      const { idle, inFlight, queued } = data.turn;
      return {
        cursor,
        more,
        idle: idle && !inFlight && !queued,
        entries: [...rows.values()].sort((a, b) =>
          BigInt(a.seq) < BigInt(b.seq) ? -1 : 1,
        ),
      };
    }
  }
}

function user(entry: Entry) {
  return entry.kind === "message" && entry.role === "user";
}

function render(
  entry: Entry,
  edited: boolean,
  sensitive: (text: string) => boolean,
) {
  const label = user(entry) ? "**You · Grok Bot**\n\n" : "";
  const content = !entry.text?.trim()
    ? entry.kind === "voice-call"
      ? "Voice call · Open in Grok Bot"
      : "Attachment or card · Open in Grok Bot"
    : sensitive(entry.text)
      ? "Message hidden because it may contain credentials."
      : user(entry)
        ? quote(entry.text)
        : replyText(entry.text);
  const text = (edited ? "**Updated in Grok Bot**\n\n" : "") + label + content;
  const key = { providerItemId: "grok-" + entry.updatedSeq };
  return [
    { kind: "item.open", key, item: { type: "agentMessage", text: "" } },
    { kind: "item.textDelta", key, channel: "agentMessage", text },
    { kind: "item.textClose", key, channel: "agentMessage", text },
  ] as const;
}

export function mirror(
  bot: Chat,
  kv: Kv,
  host: Host,
  available: (threadId: string, background: boolean) => Promise<boolean>,
  sensitive: (text: string) => boolean,
) {
  const key = "chat-" + bot.model;
  const lifetime = new AbortController();
  let idleRead: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let delay = 12000;

  async function refresh(
    state: Progress,
    signal: AbortSignal,
    background: boolean,
  ) {
    let posted = false;
    let replied = false;
    for (;;) {
      const data = await read(bot, signal, state.cursor);
      if (!(await available(state.thread, background)))
        throw new UserError("Open the linked Grok Bot thread before sending.");
      signal.throwIfAborted();
      const before = state.cursor;
      const deltas: Parameters<Host["emit"]>[1][number][] = [];
      const expired = state.echo && state.echo.until <= Date.now();
      if (expired) delete state.echo;
      const recent = new Map(state.recent);
      for (const entry of data.entries) {
        const edited = BigInt(entry.seq) <= BigInt(state.last);
        if (!edited) state.last = entry.seq;
        if (
          !user(entry) &&
          entry.kind !== "send-message" &&
          entry.kind !== "voice-call"
        )
          continue;
        // Grok can advance updatedSeq without changing a message.
        // Remember the outgoing echo too, or it returns as a user edit.
        const hash = digest(
          JSON.stringify([entry.kind, entry.role, entry.text]),
        );
        if (edited && recent.get(entry.seq) === hash) continue;
        recent.set(entry.seq, hash);
        if (recent.size > 32) recent.delete(recent.keys().next().value!);
        if (!edited && user(entry)) {
          posted = true;
          // Entries have no client message ID. Never discard a different text.
          if (
            state.echo &&
            entry.text &&
            echoHash(entry.text) === state.echo.hash
          ) {
            delete state.echo;
            continue;
          }
        }
        if (!edited && entry.kind === "send-message" && (posted || !state.echo))
          replied = true;
        deltas.push(...render(entry, edited, sensitive));
      }
      if (deltas.length) {
        if (background) deltas.unshift({ kind: "turn.open" });
        if (background)
          deltas.push({ kind: "turn.boundary", status: "completed" });
        host.emit(state.thread, deltas);
      }
      state.cursor = data.cursor;
      state.recent = [...recent];
      if (expired || before !== data.cursor || (!background && before === "-1"))
        await kv.set(key, state);
      if (!data.more) return { idle: data.idle, replied, posted };
    }
  }

  async function poll() {
    const controller = new AbortController();
    idleRead = controller;
    try {
      const state = await kv.get<Progress>(key);
      if (state && (await available(state.thread, true)))
        await refresh(state, controller.signal, true);
      delay = 12000;
    } catch {
      if (!controller.signal.aborted) delay = Math.min(delay * 2, 120000);
    } finally {
      idleRead = undefined;
      if (!lifetime.signal.aborted) timer = setTimeout(poll, delay);
    }
  }
  timer = setTimeout(poll, 1000);

  return {
    pause() {
      idleRead?.abort();
    },
    dispose() {
      lifetime.abort();
      idleRead?.abort();
      clearTimeout(timer);
    },
    async send(
      thread: string,
      text: string | undefined,
      stop: AbortSignal,
      finish: () => void,
      fail: (message: string) => void,
    ) {
      const signal = AbortSignal.any([stop, lifetime.signal]);
      if (!(await available(thread, false)))
        throw new UserError("Open this bot in the configured project.");
      const saved = await kv.get<Progress>(key);
      const state: Progress =
        saved?.thread === thread ? saved : { thread, cursor: "-1", last: "-1" };
      const { idle } = await refresh(state, signal, false);
      signal.throwIfAborted();
      if (text === undefined) return finish();
      if (!idle)
        throw new UserError(
          "Grok Bot is still working. Wait for its reply before sending.",
        );
      state.echo = { hash: echoHash(text), until: Date.now() + 10 * 60000 };
      await kv.set(key, state);
      signal.throwIfAborted();
      const messageId = randomUUID();
      try {
        const receipt = await request(
          bot.key,
          signal,
          "/" + bot.chat.session + "/messages",
          {
            text,
            messageId,
          },
        );
        if (
          receipt.messageId !== messageId ||
          !["accepted_temporal", "duplicate"].includes(receipt.delivery)
        )
          throw new Error();
      } catch {
        throw new UserError(
          "Grok Bot may have received the message. Check its chat before retrying.",
        );
      }
      signal.throwIfAborted();
      // Release the selected tools as soon as the POST succeeds. Keep reading
      // until idle. A bot may finish a run without posting a text reply.
      let busy = false;
      let posted = false;
      let idleReads = 0;
      let failures = 0;
      let next = setTimeout(follow, 900);
      signal.addEventListener("abort", () => clearTimeout(next), {
        once: true,
      });
      async function follow() {
        try {
          const batch = await refresh(state, signal, false);
          posted ||= batch.posted;
          if (!batch.idle) busy = true;
          else if (posted || busy) {
            if (busy || batch.replied || ++idleReads >= 5) return finish();
          } else if (++idleReads >= 20) {
            return fail(
              "No delivery confirmation. Check Grok Bot before retrying.",
            );
          }
          failures = 0;
        } catch {
          if (signal.aborted) return;
          if (++failures === 3)
            return fail(
              "Grok Bot may still be working. Check its chat before retrying.",
            );
        }
        if (!signal.aborted) next = setTimeout(follow, 900 * 2 ** failures);
      }
    },
  };
}
