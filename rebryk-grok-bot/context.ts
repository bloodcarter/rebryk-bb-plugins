import type {
  BbPluginApi,
  experimental_PluginServerBridgeTurnStartParams as Turn,
} from "@get-bb/plugin-sdk";
import { z } from "zod";

export class UserError extends Error {}

export interface Source {
  kind: "thread" | "memory";
  id: string;
  projectId?: string;
  seq?: number;
}

const invalid = () =>
  new UserError(
    "Check the references. Use a thread, a message or a memory ID.",
  );

// Replace picker labels first. The label can be arbitrary text, including
// references of its own. Only the structured resource identifies a thread.
export function parseInput(input: Turn["input"]) {
  let prompt = "";
  // Match the picker metadata to this occurrence, even when a plain ID in
  // the same message names a different excerpt from the same thread.
  const selections = new Map<
    number,
    { threadId: string; projectId?: string }
  >();
  let relayed = false;
  for (const part of input) {
    // BB puts the sender on the first text part, which can be hidden.
    if (part.type === "text" && /\[bb message from thread:/i.test(part.text))
      relayed = true;
    if (part.visibility === "agent-only") continue;
    if (part.type !== "text")
      throw new UserError("Grok Bot accepts text only.");
    const text = part.text.replace(
      /^\[bb message from thread:thr_[\w-]+\]\s*/i,
      "",
    );
    let boundary = 0;
    for (const { start, end, resource } of [...part.mentions].sort(
      (a, b) => a.start - b.start,
    )) {
      if (
        resource.kind !== "thread" ||
        !/^thr_[\w-]+$/.test(resource.threadId) ||
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < boundary ||
        start >= end ||
        end > text.length
      )
        throw invalid();
      prompt += text.slice(boundary, start);
      selections.set(prompt.length, resource);
      const seq = text.slice(start, end).match(/#msg=(\d+)$/)?.[0] ?? "";
      prompt += "@thread:" + resource.threadId + seq;
      boundary = end;
    }
    prompt += text.slice(boundary) + "\n";
  }
  const length = prompt.trim().length;
  if (!length || length > 8000) throw new UserError("Send 1–8,000 characters.");
  const sources: Source[] = [];
  const message = prompt.replace(
    /@thread:(thr_[\w-]+)(?:#msg=(\d+))?(?![\w#-]|\.\d)|@memory:(mem_[\w-]+)/g,
    (_, thread: string, number: string, memory: string, offset: number) => {
      const selected = selections.get(offset);
      if (selected && selected.threadId !== thread) throw invalid();
      if (sources.length >= 4)
        throw new UserError("Share at most four references per task.");
      const seq = number === undefined ? undefined : Number(number);
      if (seq !== undefined && (!Number.isSafeInteger(seq) || seq < 1))
        throw invalid();
      sources.push(
        memory
          ? { kind: "memory", id: memory }
          : {
              kind: "thread",
              id: thread,
              seq,
              projectId: selected?.projectId,
            },
      );
      return `[${sources.length}]`;
    },
  );
  if (/@(?:thread|memory):|]\s*#msg=/.test(message)) throw invalid();
  return { message: message.trim(), sources, relayed };
}

type Sdk = BbPluginApi["sdk"];

export async function targetThread(
  sdk: Sdk,
  sourceId: string,
  { id: threadId, projectId }: Source,
) {
  const target = await sdk.threads.get({ threadId }).catch(() => undefined);
  if (
    threadId === sourceId ||
    target?.id !== threadId ||
    !target.projectId ||
    (projectId !== undefined && target.projectId !== projectId) ||
    target.visibility !== "visible" ||
    target.archivedAt !== null ||
    target.deletedAt !== null
  ) {
    throw new UserError(
      "Check the link and choose a visible, unarchived thread other than this one.",
    );
  }
  return target;
}

const memoryList = z.object({
  memories: z.array(
    z.object({
      id: z.string(),
      scope: z.enum(["project", "global"]),
      projectId: z.string().nullable(),
      name: z.string().optional(),
      summary: z.string(),
      details: z.string().optional(),
      tags: z.array(z.string()).optional(),
    }),
  ),
});

export async function memoriesFor(sdk: Sdk, projectId: string) {
  const { memories } = await sdk.plugins.callRpc({
    pluginId: "memory",
    method: "listMemories",
    input: null,
    outputSchema: memoryList,
  });
  return memories.filter((m) =>
    m.scope === "global" ? m.projectId === null : m.projectId === projectId,
  );
}

async function readText(
  sdk: Sdk,
  { kind, id, seq, projectId }: Source & { projectId: string },
) {
  if (kind === "memory") {
    const memory = (await memoriesFor(sdk, projectId)).find((m) => m.id === id);
    return excerpt(memory?.summary);
  }
  if (seq === undefined)
    return excerpt((await sdk.threads.output({ threadId: id })).output);
  const { message } = await sdk.threads.message({
    threadId: id,
    seq,
    before: 0,
    after: 0,
  });
  if (
    message.threadId === id &&
    message.messageSeq === seq &&
    (message.role === "assistant" || message.initiator === "user")
  )
    return excerpt(message.text);
  throw invalid();
}

export function excerpt(text: string | null | undefined) {
  if (!text?.trim())
    throw new UserError("No shareable text found for this reference.");
  return text.length > 1200
    ? text.slice(0, 1200).replace(/[\ud800-\udbff]$/, "") + "…"
    : text;
}

export async function contextFor(
  sdk: Sdk,
  threadId: string,
  { sources: references, relayed }: ReturnType<typeof parseInput>,
) {
  if (!references.length) return { sources: [], excerpts: [] };
  const { projectId: home } = await sdk.threads.get({ threadId });
  const entries = await Promise.all(
    references.map(async (ref, i) => {
      // Pasted links can lose picker metadata. Resolve the project in BB
      // and pin it for follow-up questions. Agent links stay local.
      const target =
        ref.kind === "thread"
          ? await targetThread(
              sdk,
              threadId,
              relayed ? { ...ref, projectId: home } : ref,
            )
          : null;
      const projectId = target?.projectId ?? home;
      const source = { ...ref, projectId, crossProject: projectId !== home };
      const title =
        target?.title?.replace(/\s+/g, " ").slice(0, 120) || undefined;
      const text = await readText(sdk, source);
      return {
        source,
        excerpt: { number: i + 1, kind: ref.kind, title, text },
      };
    }),
  );
  return {
    sources: entries.map((e) => e.source),
    excerpts: entries.map((e) => e.excerpt),
  };
}

// Render untrusted text literally, including BB embeds and Markdown images.
export function literal(text: string, preview = false) {
  // Let BB wrap ordinary prose on narrow screens. Only generated number
  // markers can contain brackets. Anything resembling markup stays inert.
  const prose = text.replace(/\[[1-4]\]/g, "");
  if (
    /^[\p{L}\p{N}\p{M}\p{Extended_Pictographic} \n.,!?"'’“”–—()-]+$/u.test(
      prose,
    ) &&
    !text.includes("](")
  ) {
    return preview ? text.replace(/^/gm, "> ") : text;
  }
  const runs = text.match(/`+/g) ?? [];
  const fence = "`".repeat(
    runs.reduce((n, run) => Math.max(n, run.length + 1), 3),
  );
  return `${fence}text\n${text}\n${fence}`;
}
