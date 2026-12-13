import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type {
  BbPluginApi,
  experimental_PluginServerBridgeFactory as Factory,
  experimental_PluginServerBridgeTurnStartParams as Turn,
} from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseChats } from "./chat";
import { excerpt, parseInput } from "./context";
import { quote, replyText } from "./format";
import plugin, { parseBots } from "./server";

const url = "https://api2.cursor.sh/automations/webhook/test";
const key = "example-test-key-123";
const config = `Writer ${url} ${key}, Reader ${url}2 ${key}2`;
const [writer, reader] = parseBots(config);
const answer = (choice = "allow") => ({
  kind: "user_answer",
  answers: { consent: { selected: [choice] } },
});
const text = (text: string) => ({ type: "text" as const, text, mentions: [] });
const picked = (projectId: string) => ({
  ...text("Use @draft"),
  mentions: [
    {
      start: 4,
      end: 10,
      resource: {
        kind: "thread" as const,
        threadId: "thr_b",
        projectId,
        label: "draft",
      },
    },
  ],
});
const tick = () => new Promise((resolve) => setImmediate(resolve));
const cleanup: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function setup(
  bots = config,
  store = new Map<string, unknown>(),
  chats = "",
  toolsThread = "",
  accountKey?: string,
) {
  const emit = vi.fn();
  const requestInteraction = vi.fn().mockResolvedValue(answer());
  const modelsChanged = vi.fn();
  const post = vi.fn().mockImplementation(async () => new Response("ignored"));
  vi.stubGlobal("fetch", post);
  const thread = {
    projectId: "proj_test",
    status: "idle",
    visibility: "visible",
    archivedAt: null as number | null,
    deletedAt: null,
    providerId: "test",
  };
  const get = vi.fn(async ({ threadId }) => ({ ...thread, id: threadId }));
  function otherProject() {
    const target = { ...thread, id: "thr_b", projectId: "proj_notes" };
    get.mockImplementation(async ({ threadId }) =>
      threadId === target.id ? target : { ...thread, id: threadId },
    );
    return target;
  }
  const providerId = "rebryk-grok-bot";
  const list = vi.fn(async ({ threadIds }) => [
    {
      ...thread,
      id: threadIds?.[0] ?? "thr_b",
      providerId: threadIds ? providerId : "test",
    },
  ]);
  const spawn = vi.fn().mockResolvedValue({ id: "thr_new" });
  const requestInput = vi.fn().mockResolvedValue({ outcome: "cancelled" });
  const conversationOutline = vi
    .fn()
    .mockResolvedValue({ items: [{ messageSeq: 8 }] });
  const hook = vi.fn();
  const rpc = vi.fn();
  const send = vi
    .fn()
    .mockResolvedValue({ delivery: "sent", messageSequence: 8 });
  const message = vi.fn().mockResolvedValue({
    message: {
      role: "user",
      initiator: "user",
      threadId: "thr_b",
      messageSeq: 8,
      senderThreadId: "thr_a",
      turnId: "turn",
      text: "exact",
    },
    after: [
      {
        role: "assistant",
        threadId: "thr_b",
        turnId: "turn",
        text: "first progress update",
      },
      {
        role: "assistant",
        threadId: "thr_b",
        turnId: "turn",
        text: "approved answer",
      },
    ],
  });
  const output = vi.fn().mockResolvedValue({ output: "last reply" });
  const callRpc = vi.fn().mockResolvedValue({
    memories: [
      {
        id: "mem_1",
        scope: "project",
        projectId: "proj_test",
        summary: "short",
        details: "hidden details",
      },
      { id: "mem_2", scope: "project", projectId: "other", summary: "private" },
    ],
  });
  const register = vi.fn();
  const route = vi.fn();
  const onChange = vi.fn();
  const needsConfiguration = vi.fn();
  let values = { bots, chats, toolsThread, accountKey };
  const update = vi.fn(async (patch: Partial<typeof values>) => {
    const prev = values;
    values = { ...values, ...patch };
    onChange.mock.calls[0][0](values, prev);
    return values;
  });
  const define = vi.fn(() => ({
    get: async () => values,
    experimental_set: update,
    onChange,
  }));
  await plugin({
    status: { needsConfiguration },
    settings: { define },
    storage: {
      kv: {
        get: async (key: string) => structuredClone(store.get(key)),
        set: async (key: string, value: unknown) => store.set(key, value),
      },
    },
    experimental_hooks: { on: hook },
    rpc: { register: rpc },
    providers: { register },
    http: { route },
    ui: { requestInput },
    sdk: {
      projects: {
        get: async () => ({ name: "Example" }),
        list: async () => [{ id: "proj_test", name: "Example" }],
        newThreadExecution: async ({ providerId }: { providerId: string }) => ({
          providerId,
          model: "example-model",
        }),
      },
      threads: {
        spawn,
        conversationOutline,
        get,
        list,
        send,
        wait: vi.fn(),
        events: { wait: vi.fn().mockResolvedValue({ type: "turn/started" }) },
        message,
        output,
        defaultExecutionOptions: async () => ({ model: writer.model }),
      },
      plugins: { callRpc },
    },
    onDispose: (fn: () => void) => cleanup.push(fn),
  } as unknown as BbPluginApi);
  const provider = register.mock.calls[0][0];
  const factory: Factory = provider.experimental_serverBridge;
  const bridge = await factory({
    emit,
    requestInteraction,
    modelsChanged,
  } as unknown as Parameters<Factory>[0]);
  cleanup.push(() => bridge.dispose?.());
  const [, , handle, auth] = route.mock.calls[0];
  const client = new Client(
    { name: "test", version: "1.0" },
    { versionNegotiation: { mode: "legacy" } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://bb.test/mcp"), {
      requestInit: { headers: { "x-bb-plugin-token": "test" } },
      fetch: (input, init) =>
        handle({ req: { raw: new Request(input, init) } }),
    }),
  );
  cleanup.push(() => client.close());
  const tool = (name: string, task: string, args = {}) =>
    client.callTool({ name, arguments: { task, ...args } });
  const context = async (task: string) => {
    const response = await tool("bb_context", task);
    expect(response.isError).toBeFalsy();
    return JSON.parse((response.content as { text: string }[])[0].text);
  };
  const body = (index: number) => JSON.parse(post.mock.calls[index][1].body);
  const task = (index = 0) => body(index).task as string;
  const { botThread, addBot } = rpc.mock.calls[0][1];
  const admit = (
    threadId: string,
    model = writer.model,
    overrides = {},
    initiator = "user",
  ) =>
    hook.mock.calls[0][1]({
      thread: {
        ...thread,
        id: threadId,
        providerId,
        status: "pending",
        ...overrides,
      },
      requestedExecution: { providerId, model },
      initiator,
      senderThreadId: null,
    });
  async function start(prompt: string, overrides: Partial<Turn> = {}) {
    const turn = {
      threadId: "thr_a",
      providerThreadId: writer.model + ".session",
      input: [text(prompt)],
      clientRequestId: "req",
      dynamicTools: [],
      options: {
        model: writer.model,
        permissionMode: "accept-edits",
        permissionEscalation: "ask",
        envVars: { PRIVATE: "never" },
        instructions: "never",
      },
      ...overrides,
    } as Turn;
    const decision = await admit(turn.threadId, turn.options.model);
    if (decision.action === "reject") throw new Error(decision.message);
    await bridge.turnStart(turn);
    await tick();
  }
  return {
    provider,
    admit,
    botThread,
    update,
    add: (
      name: string,
      mode = "connect",
      projectId = "proj_test",
      kind = "client",
      signal = new AbortController().signal,
    ) =>
      addBot(
        { name, projectId, mode },
        {
          experimental_caller: { kind },
          experimental_signal: signal,
        },
      ),
    list,
    bridge,
    emit,
    post,
    start,
    client,
    body,
    task,
    tool,
    context,
    auth,
    handle,
    requestInteraction,
    define,
    modelsChanged,
    onChange,
    needsConfiguration,
    otherProject,
    get,
    send,
    callRpc,
    requestInput,
    spawn,
    conversationOutline,
    output,
    message,
  };
}

describe("Grok Bot", () => {
  it("disables misconfigured routines without displaying stored values", async () => {
    const h = await setup("old " + key);
    expect((await h.bridge.listModels!()).models).toEqual([]);
    expect(h.needsConfiguration).toHaveBeenCalledOnce();
    expect(JSON.stringify(h.needsConfiguration.mock.calls)).not.toContain(key);
  });

  it("publishes only names and stable opaque IDs and refuses silent retargeting", async () => {
    const h = await setup();
    expect(h.provider.experimental_placement).toBe("server");
    expect(h.define).toHaveBeenCalledWith({
      accountKey: expect.objectContaining({ secret: true }),
      bots: expect.objectContaining({ secret: true }),
      chats: expect.objectContaining({ secret: true }),
      toolsThread: expect.objectContaining({ type: "string" }),
    });
    const list = await h.bridge.listModels!();
    expect(list.models.map((m) => m.displayName)).toEqual(["Writer", "Reader"]);
    expect(JSON.stringify(list)).not.toContain(key);
    expect(JSON.stringify(list)).not.toContain(url);
    expect(parseBots(`Writer ${url} rotated-123456789`)[0].model).toBe(
      writer.model,
    );
    await expect(
      h.start("wrong bot", { providerThreadId: reader.model + ".session" }),
    ).rejects.toThrow();
    h.onChange.mock.calls[0][0]({ bots: `Writer ${url}3 ${key}` });
    expect(h.modelsChanged).toHaveBeenCalled();
    await expect(h.start("old bot")).rejects.toThrow();
    expect(h.post).not.toHaveBeenCalled();
  });

  it("rejects redirects, other destinations, malformed config and duplicate names or URLs", () => {
    for (const invalid of [
      url + "?token=x",
      url + "#part",
      url + "/..",
      url.replace("https", "http"),
      url.replace("sh/", "sh.example/"),
      url.replace("sh/", "sh@evil.test/"),
      "http://127.0.0.1/",
    ]) {
      expect(() => parseBots(`Test ${invalid} ${key}`)).toThrow();
    }
    for (const value of [
      config + ", writer " + url + "3 " + key,
      config + ", Extra " + url + " " + key,
      "Bad " + url + " header injected",
      "Bad " + url + " short",
    ])
      expect(() => parseBots(value)).toThrow();
  });

  it("restricts the transport and exposes exactly three scoped tools", async () => {
    const h = await setup();
    expect(h.auth).toEqual({ auth: "token" });
    for (const [path, headers] of [
      ["", {}],
      ["?token=abc", { "x-bb-plugin-token": "abc" }],
      ["", { "x-bb-plugin-token": "abc", origin: "https://example.org" }],
    ] as const) {
      const raw = new Request("https://bb.test/mcp" + path, { headers });
      expect((await h.handle({ req: { raw } })).status).toBe(403);
    }
    expect((await h.client.listTools()).tools.map((t) => t.name)).toEqual([
      "bb_context",
      "bb_ask",
      "bb_reply",
    ]);
    expect((await h.tool("bb_context", "0".repeat(64))).isError).toBe(true);
  });

  it("keeps one thread per bot across reloads and key rotation", async () => {
    const store = new Map<string, unknown>();
    const h = await setup(config, store);
    expect(await h.botThread(writer.model)).toBeNull();
    expect((await h.admit("thr_a")).action).toBe("proceed");
    const next = await setup(`Writer ${url} new-test-key-12345`, store);
    expect(await next.botThread(writer.model)).toEqual({
      threadId: "thr_a",
      projectId: "proj_test",
      name: "Writer",
    });
    expect((await next.admit("thr_a")).action).toBe("proceed");
    expect(
      await next.admit("thr_b", writer.model, { projectId: "elsewhere" }),
    ).toMatchObject({
      action: "reject",
      message: expect.stringContaining("thr_a"),
    });
    expect(await next.botThread(reader.model)).toBeNull();
    expect(next.post).not.toHaveBeenCalled();
  });

  it("releases archived or deleted threads and refuses stale sends", async () => {
    const h = await setup();
    await h.admit("thr_a");
    expect((await h.admit("thr_a", reader.model)).action).toBe("reject");
    expect(
      (await h.admit("thr_b", reader.model, { visibility: "hidden" })).action,
    ).toBe("reject");
    h.list.mockResolvedValueOnce([]);
    expect((await h.admit("thr_b")).action).toBe("proceed");
    expect(h.list).toHaveBeenCalledWith({
      threadIds: ["thr_a"],
      archived: false,
      includeHidden: false,
      limit: 1,
    });
    expect((await h.botThread(writer.model)).threadId).toBe("thr_b");
    await expect(
      h.bridge.turnStart({
        threadId: "thr_a",
        providerThreadId: writer.model + ".session",
        clientRequestId: "req",
        dynamicTools: [],
        input: [text("stale send")],
        options: { model: writer.model } as Turn["options"],
      }),
    ).rejects.toThrow("existing thread");
    expect(h.post).not.toHaveBeenCalled();
  });

  it("prevents a restored thread from claiming a different bot", async () => {
    const h = await setup();
    await h.admit("thr_old");
    h.list.mockResolvedValueOnce([]);
    await h.admit("thr_new");
    const restored = { status: "idle" };
    expect((await h.admit("thr_old", reader.model, restored)).action).toBe(
      "reject",
    );
    expect(await h.botThread(reader.model)).toBeNull();
    h.list.mockResolvedValueOnce([]);
    expect((await h.admit("thr_old", writer.model, restored)).action).toBe(
      "proceed",
    );
  });

  it("completes a hidden BB reminder locally without starting a Grok task", async () => {
    const h = await setup();
    await h.start("", {
      input: [{ ...text("private @thread:thr_b"), visibility: "agent-only" }],
    });
    expect(h.emit).toHaveBeenCalledWith("thr_a", [
      { kind: "input.accepted", clientRequestId: "req" },
      { kind: "turn.open" },
      { kind: "turn.boundary", status: "completed" },
    ]);
    expect(h.get).not.toHaveBeenCalled();
    expect(h.requestInteraction).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
    await h.start("next");
    expect(h.body(0).message).toBe("next");
  });

  it("routes visible text only and consumes each ticket once in its own thread", async () => {
    const h = await setup();
    await h.start("", {
      input: [text("draft"), { ...text("never"), visibility: "agent-only" }],
    });
    await h.start("other", {
      threadId: "thr_b",
      providerThreadId: reader.model + ".second",
      options: {
        model: reader.model,
        permissionMode: "accept-edits",
        permissionEscalation: "ask",
      } as Turn["options"],
    });
    const ticket = h.task();
    expect(h.task(1)).not.toEqual(ticket);
    expect(h.body(1).conversation).not.toBe(h.body(0).conversation);
    const [endpoint, request] = h.post.mock.calls[0];
    expect(endpoint).toBe(url);
    expect(h.post.mock.calls[1][0]).toBe(reader.url);
    expect(request).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { Authorization: "Bearer " + key },
    });
    expect(JSON.parse(request.body)).toEqual({
      message: "draft",
      task: expect.stringMatching(/^[0-9a-f]{64}$/),
      conversation: expect.stringMatching(/^[a-f0-9]{32}$/),
      hasContext: false,
    });
    expect(h.get).not.toHaveBeenCalled();
    expect(h.requestInteraction).not.toHaveBeenCalled();
    expect(JSON.stringify(h.emit.mock.calls)).not.toContain("completed");
    const reply = { text: "```ui\nFile('/tmp/secret')\n```" };
    const results = await Promise.all([
      h.tool("bb_reply", ticket, reply),
      h.tool("bb_reply", ticket, reply),
    ]);
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    expect(h.emit.mock.calls.at(-1)![0]).toBe("thr_a");
    expect(h.emit.mock.calls.at(-1)![1][1].text).toBe(
      "```\nFile('/tmp/secret')\n```",
    );
    expect((await h.tool("bb_context", ticket)).isError).toBe(true);
    expect(await h.context(h.task(1))).toEqual({ excerpts: [] });
    await h.tool("bb_reply", h.task(1), { text: "other answer" });
    expect(h.emit.mock.calls.at(-1)![0]).toBe("thr_b");
    await h.start("revise");
    expect(h.body(2).conversation).toBe(h.body(0).conversation);
    expect((await h.context(h.task(2))).previous).toEqual(reply.text);
  });

  it("withholds possible credentials and closes the task immediately", async () => {
    const h = await setup();
    for (const i of [0, 1, 2]) {
      await h.start("draft");
      const ticket = h.task(i);
      const raw = [ticket, key, "prefix" + ticket + "suffix"][i];
      expect((await h.tool("bb_reply", ticket, { text: raw })).isError).toBe(
        true,
      );
      expect((await h.tool("bb_context", ticket)).isError).toBe(true);
      expect(h.emit.mock.calls.at(-1)![1][0]).toMatchObject({
        status: "failed",
        error: { message: expect.stringContaining("withheld") },
      });
      expect(JSON.stringify(h.emit.mock.calls)).not.toContain(raw);
    }
  });

  it("confirms a relayed message and removes the sending thread ID", async () => {
    const h = await setup();
    h.requestInteraction.mockResolvedValueOnce(answer("cancel"));
    const prefix = "[bb message from thread:thr_b]\n\n";
    await h.start(prefix + "private");
    expect(h.post).not.toHaveBeenCalled();
    expect(JSON.stringify(h.requestInteraction.mock.calls)).toContain(
      "from another BB thread",
    );
    await h.start(prefix + "hello");
    expect(h.requestInteraction).toHaveBeenCalledTimes(2);
    expect(JSON.parse(h.post.mock.calls[0][1].body).message).toBe("hello");
  });

  it("holds early callbacks until Grok confirms the webhook with HTTP 200", async () => {
    const h = await setup();
    for (const status of [202, 200]) {
      const ack = Promise.withResolvers<Response>();
      h.post.mockReturnValueOnce(ack.promise);
      await h.start("draft");
      const ticket = h.task(h.post.mock.calls.length - 1);
      const result = h.tool("bb_reply", ticket, { text: "early" });
      await tick();
      expect(h.emit.mock.calls.at(-1)![1].at(-1).kind).toBe("turn.open");
      ack.resolve(new Response(null, { status }));
      expect(Boolean((await result).isError)).toBe(status !== 200);
      expect((await h.tool("bb_context", ticket)).isError).toBe(true);
    }
  });

  it("truncates excerpts without splitting an emoji", () => {
    const prefix = "a".repeat(1199);
    expect(excerpt(prefix + "🙂")).toBe(prefix + "…");
  });

  it("waits for explicit approval and limits a snapshot to selected text", async () => {
    const h = await setup();
    const approval = Promise.withResolvers<ReturnType<typeof answer>>();
    h.requestInteraction.mockReturnValueOnce(approval.promise);
    await h.start("", {
      input: [
        {
          type: "text",
          text: "Ask @title and @memory:mem_1",
          mentions: [
            {
              start: 4,
              end: 10,
              resource: { kind: "thread", threadId: "thr_b", label: "title" },
            },
          ],
        },
      ],
    });
    expect(h.post).not.toHaveBeenCalled();
    expect(JSON.stringify(h.requestInteraction.mock.calls)).toContain(
      "last reply",
    );
    approval.resolve(answer());
    await tick();
    expect(JSON.parse(h.post.mock.calls[0][1].body).message).toBe(
      "Ask [1] and [2]",
    );
    expect(await h.context(h.task())).toEqual({
      excerpts: [
        { number: 1, kind: "thread", text: "last reply" },
        { number: 2, kind: "memory", text: "short" },
      ],
    });
    expect(
      (await h.tool("bb_context", h.task(), { threadId: "thr_c" })).isError,
    ).toBe(true);
    expect(
      (await h.tool("bb_ask", h.task(), { number: 2, question: "Do it" }))
        .isError,
    ).toBe(true);
  });

  it("requires approval twice to ask a linked thread and share its answer", async () => {
    const h = await setup();
    await h.start("use @thread:thr_b#msg=8");
    expect((await h.context(h.task())).excerpts[0].text).toBe("exact");
    const item = { number: 1, question: "Which day?" };
    const consent = Promise.withResolvers<ReturnType<typeof answer>>();
    h.requestInteraction.mockReturnValueOnce(consent.promise);
    expect((await h.tool("bb_ask", h.task(), item)).isError).toBeFalsy();
    expect((await h.tool("bb_ask", h.task(), item)).isError).toBe(true);
    expect(h.send).not.toHaveBeenCalled();
    expect((await h.context(h.task())).question.status).toBe("pending");
    consent.resolve(answer());
    await tick();
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thr_b",
        senderThreadId: "thr_a",
        mode: "start",
      }),
    );
    expect(h.requestInteraction).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(h.requestInteraction.mock.calls)).not.toContain(
      "first progress update",
    );
    expect((await h.context(h.task())).question.answer).toBe("approved answer");
  });

  it("keeps the agent's answer in BB when sharing it is declined", async () => {
    const h = await setup();
    await h.start("@thread:thr_b");
    h.requestInteraction
      .mockResolvedValueOnce(answer())
      .mockResolvedValueOnce(answer("cancel"));
    await h.tool("bb_ask", h.task(), { number: 1, question: "Which day?" });
    await tick();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect((await h.context(h.task())).question).toEqual({
      status: "unavailable",
    });
  });

  it("never sends a declined question or shares an unrelated reply", async () => {
    const h = await setup();
    await h.start("@thread:thr_b");
    h.requestInteraction.mockResolvedValueOnce(answer("cancel"));
    await h.tool("bb_ask", h.task(), { number: 1, question: "send?" });
    await tick();
    expect(h.send).not.toHaveBeenCalled();
    await h.tool("bb_reply", h.task(), { text: "done" });
    await h.start("@thread:thr_b");
    h.message.mockResolvedValueOnce({
      message: {
        role: "user",
        threadId: "thr_b",
        turnId: "one",
        messageSeq: 8,
        senderThreadId: "thr_a",
      },
      after: [
        {
          role: "assistant",
          threadId: "thr_b",
          turnId: "other",
          text: "unrelated",
        },
      ],
    });
    await h.tool("bb_ask", h.task(1), { number: 1, question: "again?" });
    await tick();
    expect((await h.context(h.task(1))).question).toEqual({
      status: "unavailable",
    });
  });

  it("limits cross-project access to the selected thread and reviewed answer", async () => {
    const h = await setup();
    h.otherProject();
    const input = [picked("proj_notes"), text("and @memory:mem_1")];
    h.requestInteraction.mockResolvedValueOnce(answer("cancel"));
    await h.start("", { input });
    const preview =
      h.requestInteraction.mock.calls[0][0].payload.questions[0].prompt;
    expect(preview).toContain("another BB project");
    expect(preview).toContain("last reply");
    expect(h.post).not.toHaveBeenCalled();

    await h.start("", { input });
    expect(h.body(0).message).toBe("Use [1]\nand [2]");
    expect(await h.context(h.task())).toEqual({
      excerpts: [
        { number: 1, kind: "thread", text: "last reply" },
        { number: 2, kind: "memory", text: "short" },
      ],
    });
    await h.tool("bb_ask", h.task(), { number: 1, question: "When?" });
    await tick();
    expect(h.requestInteraction).toHaveBeenCalledTimes(4);
    for (const [request] of h.requestInteraction.mock.calls)
      expect(request.payload.questions[0].prompt).toContain(
        "another BB project",
      );
    expect(h.send).toHaveBeenCalledOnce();
    expect((await h.context(h.task())).question.answer).toBe("approved answer");
  });

  it("blocks stale, hidden and relayed cross-project references before reading", async () => {
    const h = await setup();
    const target = h.otherProject();
    await h.start("[bb message from thread:thr_c]\n@thread:thr_b");
    await h.start("", { input: [picked("proj_elsewhere")] });
    await h.start("", {
      input: [text("[bb message from thread:thr_c]"), picked("proj_notes")],
    });
    await h.start("", {
      input: [
        { ...text("[bb message from thread:thr_c]"), visibility: "agent-only" },
        text("@thread:thr_b"),
      ],
    });
    target.visibility = "hidden";
    await h.start("", { input: [picked("proj_notes")] });
    await h.start("@thread:thr_b");
    expect(h.output).not.toHaveBeenCalled();
    expect(h.requestInteraction).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });

  it("does not extend a picker selection to another message from the same thread", () => {
    const { sources } = parseInput([
      text("  @thread:thr_b#msg=8"),
      picked("proj_notes"),
    ]);
    expect(sources[0].projectId).toBeUndefined();
    expect(sources[1].projectId).toBe("proj_notes");
  });

  it("pins a pasted thread's project before asking an approved question", async () => {
    const h = await setup();
    const target = h.otherProject();
    await h.start("@thread:thr_b");
    h.requestInteraction.mockImplementationOnce(async () => {
      target.projectId = "proj_elsewhere";
      return answer();
    });
    await h.tool("bb_ask", h.task(), { number: 1, question: "When?" });
    await tick();
    expect(h.send).not.toHaveBeenCalled();
    expect((await h.context(h.task())).question.status).toBe("unavailable");
  });

  it("fails closed on invalid references, credentials, private memories and cancellations", async () => {
    const h = await setup();
    expect(() =>
      parseInput([{ type: "image", url: "file:///image" }]),
    ).toThrow();
    for (const prompt of [
      "",
      key,
      "Authorization: Bearer secret",
      "@thread:thr_a",
      "@memory:mem_2",
      "@thread:thr_b#msg=0",
      "@thread:thr_b#msg=bad",
      "@memory:mem_1 ".repeat(5),
    ])
      await h.start(prompt);
    h.requestInteraction.mockResolvedValueOnce(answer("cancel"));
    await h.start("@thread:thr_b");
    expect(h.post).not.toHaveBeenCalled();
  });

  it("expires tasks on stop, settings change and timeout without retrying", async () => {
    const h = await setup();
    const stop = () =>
      h.bridge.threadStop({
        threadId: "thr_a",
        providerThreadId: writer.model + ".session",
        intent: "interrupt",
        activeTurnId: null,
      });
    const consent = Promise.withResolvers<ReturnType<typeof answer>>();
    h.requestInteraction.mockReturnValueOnce(consent.promise);
    await h.start("@thread:thr_b");
    await stop();
    consent.resolve(answer());
    await tick();
    expect(h.post).not.toHaveBeenCalled();
    await h.start("one");
    await stop();
    await h.start("two");
    h.onChange.mock.calls[0][0]({ bots: config });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await h.start("three");
    await vi.advanceTimersByTimeAsync(600001);
    vi.useRealTimers();
    for (let i = 0; i < 3; i++)
      expect(
        (await h.tool("bb_reply", h.task(i), { text: "late" })).isError,
      ).toBe(true);
    expect(h.post).toHaveBeenCalledTimes(3);
  });

  it("ignores the webhook body and never repeats upstream errors or credentials", async () => {
    const h = await setup();
    h.post
      .mockResolvedValueOnce(new Response(key, { status: 302 }))
      .mockRejectedValueOnce(new Error(url + key));
    await h.start("one");
    await h.start("two");
    expect(JSON.stringify(h.emit.mock.calls)).toContain("may have started");
    expect(JSON.stringify(h.emit.mock.calls)).not.toContain(key);
    expect(JSON.stringify(h.emit.mock.calls)).not.toContain(url);
    expect((await h.tool("bb_context", h.task())).isError).toBe(true);
    expect(h.post).toHaveBeenCalledTimes(2);
  });
});

const direct = {
  name: "My Bot",
  key: "dedicated-test-credential",
  projectId: "proj_test",
  session: "abcdefgh",
  replaces: "Writer",
  tools: true,
};
const base = "https://api.cursor.com/v0/grokbot/sessions/abcdefgh";
const userEntry = (seq: number, text: string) => ({
  seq: String(seq),
  updatedSeq: String(seq),
  kind: "message",
  role: "user",
  text,
});
const replyEntry = (seq: number, text?: string) => ({
  seq: String(seq),
  updatedSeq: String(seq),
  kind: "send-message",
  text,
});
function transcript(entries: object[] = [], tail = -1, idle = true) {
  return Response.json({
    entries,
    latestUpdatedSeq: String(tail),
    turn: { idle, inFlight: !idle, queued: 0 },
  });
}
function receipt(_: string, { body }: { body: string }) {
  return Response.json({
    messageId: JSON.parse(body).messageId,
    delivery: "accepted_temporal",
  });
}

async function withChat(
  store = new Map<string, unknown>(),
  options = direct,
  toolsThread = "",
) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const h = await setup(config, store, JSON.stringify([options]), toolsThread);
  const models = (await h.bridge.listModels!()).models;
  const model = models[0].id;
  const sendChat = (s: string) =>
    h.start(s, {
      providerThreadId: model + ".session",
      options: {
        model,
        permissionMode: "accept-edits",
        permissionEscalation: "ask",
      } as Turn["options"],
    });
  const messages = () =>
    h.emit.mock.calls
      .flatMap(([, batch]) => batch)
      .filter((item) => item.kind === "item.textClose")
      .map((item) => item.text);
  return { ...h, model, models, sendChat, messages };
}

describe("Grok Bot setup", () => {
  const empty = {
    id: "new_chat",
    name: "Marketing",
    latestUpdatedSeq: "-1",
    createdAtMs: Date.now(),
  };

  it("creates the first bot and starts only a local sync in the chosen project", async () => {
    const h = await setup("", new Map(), "", "", direct.key);
    h.post.mockResolvedValueOnce(Response.json(empty));
    expect(await h.add(empty.name, "create")).toEqual({ threadId: "thr_new" });
    expect(h.post).toHaveBeenCalledExactlyOnceWith(
      "https://api.cursor.com/v0/grokbot/sessions",
      expect.objectContaining({
        method: "POST",
        credentials: "omit",
        redirect: "error",
        body: JSON.stringify({ name: empty.name }),
      }),
    );
    const [bot] = parseChats(h.update.mock.calls[0][0].chats);
    expect(bot.chat).toMatchObject({
      session: empty.id,
      projectId: direct.projectId,
      tools: false,
    });
    expect(h.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        model: bot.model,
        projectId: direct.projectId,
        prompt: "Connect chat",
        title: empty.name,
      }),
    );
    expect(h.modelsChanged).toHaveBeenCalledOnce();
    expect(JSON.stringify(await h.bridge.listModels!())).not.toContain(
      direct.key,
    );
  });

  it("appends without resetting a working bot or granting the new one project tools", async () => {
    const h = await withChat();
    h.post.mockResolvedValueOnce(transcript()).mockImplementationOnce(receipt);
    await h.sendChat("wait");
    h.post.mockResolvedValueOnce(
      Response.json({ ...empty, latestUpdatedSeq: "9" }),
    );
    expect(await h.add(empty.name, "connect", "proj_different")).toEqual({
      threadId: "thr_new",
    });
    const chats = parseChats(h.update.mock.calls[0][0].chats);
    expect(chats[0]).toEqual(parseChats(JSON.stringify([direct]))[0]);
    expect(chats[1]).toMatchObject({
      key: direct.key,
      chat: { projectId: "proj_different", tools: false },
    });
    expect(JSON.stringify(h.emit.mock.calls)).not.toContain("settings changed");
    expect(await h.add(direct.name)).toEqual({ threadId: "thr_a" });
    expect(
      await h.add(direct.name, "connect", "proj_different"),
    ).toHaveProperty("error");
    expect(await h.add(direct.name, "create")).toHaveProperty("error");
    expect(h.spawn).toHaveBeenCalledOnce();
    expect(h.post).toHaveBeenCalledTimes(3);
  });

  it("relinks an archived bot by session without carrying tools to another project", async () => {
    const h = await withChat(new Map(), direct, "thr_a");
    await h.admit("thr_a", h.model);
    h.list.mockResolvedValueOnce([]);
    expect(await h.add(direct.name, "connect", "proj_new")).toEqual({
      threadId: "thr_new",
    });
    expect(parseChats(h.update.mock.calls[0][0].chats)[0]).toMatchObject({
      model: h.model,
      chat: { session: direct.session, projectId: "proj_new", tools: false },
    });
    expect(h.post).not.toHaveBeenCalled();
    expect(h.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "proj_new" }),
    );
  });

  it("refuses ambiguous accounts, other plugins, credentials and name collisions before sending", async () => {
    const h = await setup(
      config,
      new Map(),
      JSON.stringify([
        direct,
        { ...direct, name: "Another", key: direct.key + "X", session: "other" },
      ]),
    );
    expect(await h.add(empty.name)).toHaveProperty("error");
    const single = await withChat();
    expect(
      await single.add(empty.name, "create", "proj_test", "plugin"),
    ).toHaveProperty("error");
    expect(await single.add(direct.key)).toHaveProperty("error");
    expect(await single.add("reader")).toHaveProperty("error");
    expect(h.post).not.toHaveBeenCalled();
    expect(single.post).not.toHaveBeenCalled();
  });

  it("does not import old history on Create or save unexpected sessions", async () => {
    const h = await withChat();
    for (const result of [
      { ...empty, latestUpdatedSeq: "0" },
      { ...empty, createdAtMs: 10 },
      { ...empty, id: direct.session },
      { ...empty, name: "other" },
      { ...empty, id: "bad/path" },
      { id: empty.id, name: empty.name },
    ]) {
      h.post.mockResolvedValueOnce(Response.json(result));
      expect(await h.add(empty.name, "create")).toHaveProperty("error");
    }
    h.post.mockResolvedValueOnce(new Response(direct.key, { status: 403 }));
    expect(await h.add(empty.name)).toEqual({
      error: "Update the Grok Bot chat key in plugin settings.",
    });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it("serializes setup and leaves intervening settings changes intact", async () => {
    const h = await withChat();
    h.post.mockImplementationOnce(async () => {
      await h.update({ chats: "" });
      return Response.json(empty);
    });
    const first = h.add(empty.name);
    expect(await h.add("Other")).toHaveProperty("error");
    expect(await first).toHaveProperty("error");
    expect(h.update).toHaveBeenCalledOnce();
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it("persists a created session even if the UI closes before the save", async () => {
    const h = await withChat();
    const client = new AbortController();
    h.post.mockImplementationOnce(async () => {
      client.abort();
      return Response.json(empty);
    });
    expect(
      await h.add(
        empty.name,
        "create",
        direct.projectId,
        "client",
        client.signal,
      ),
    ).toEqual({ threadId: "thr_new" });
    expect(h.update).toHaveBeenCalledOnce();
    expect(h.spawn).toHaveBeenCalledOnce();
  });

  it("stops active work when adding another bot also rotates a key", async () => {
    const h = await withChat();
    h.post.mockResolvedValueOnce(transcript()).mockImplementationOnce(receipt);
    await h.sendChat("wait");
    await h.update({
      chats: JSON.stringify([
        { ...direct, key: direct.key + "-new" },
        { ...direct, name: empty.name, session: empty.id },
      ]),
    });
    expect(JSON.stringify(h.emit.mock.calls)).toContain("settings changed");
  });

  it("polls an empty chat and imports its first message at sequence zero", async () => {
    const h = await withChat();
    h.post
      .mockResolvedValueOnce(transcript())
      .mockResolvedValueOnce(transcript([replyEntry(0, "first")], 0));
    await h.sendChat("Connect chat");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.messages()).toEqual(["first"]);
  });
});

describe("Linked Grok Bot chats", () => {
  it("restricts initial import by author, project and session", async () => {
    const h = await withChat();
    expect(h.models.map((m) => m.displayName)).toEqual([
      "My Bot · Example",
      "Reader",
    ]);
    expect(JSON.stringify(h.models)).not.toContain(direct.key);
    expect(JSON.stringify(h.models)).not.toContain(direct.session);
    expect(
      await h.admit("thr_a", h.model, { projectId: "proj_other" }),
    ).toMatchObject({ action: "reject" });
    expect(await h.admit("thr_a", h.model, {}, "agent")).toMatchObject({
      action: "reject",
    });
    expect(await h.admit("thr_a", h.model, {}, "system")).toMatchObject({
      action: "reject",
    });
    expect(h.post).not.toHaveBeenCalled();
    await h.admit("thr_a", h.model);
    for (const author of ["system", "mixed"]) {
      expect(
        await h.admit("thr_a", h.model, { status: "idle" }, author),
      ).toMatchObject({ action: "reject" });
    }
    for (const batch of [
      [direct, direct],
      [{ ...direct, session: "../bad" }],
      [{ ...direct, key: "bad\nheader" }],
      [{ ...direct, url: "https://other" }],
    ]) {
      expect(() => parseChats(JSON.stringify(batch))).toThrow();
    }
  });

  it("renders regular replies in chat and keeps only actual code fenced", async () => {
    const h = await withChat();
    const prose =
      "Done: **three options** for `mcp` — 100% ✅\n\n- Search\n- Read";
    h.post.mockResolvedValueOnce(
      transcript(
        [
          replyEntry(1, prose),
          replyEntry(2, "Before\n\n~~~app\n<img>\n~~~\n\nAfter"),
        ],
        2,
      ),
    );
    await h.sendChat("Connect chat");
    expect(h.messages()).toEqual([prose, "Before\n\n```\n<img>\n```\n\nAfter"]);
  });

  it("keeps reference definitions visible in approval previews", () => {
    expect(quote("x\n[1]: y")).toBe("```\nx\n[1]: y\n```");
    expect(quote("[1] thread · Notes")).toBe("> [1] thread · Notes");
  });

  it("escapes active Markdown even in a list or after a backslash", () => {
    expect(replyText("![x](file)\n<img>\n> ::demo{}\n- ```ui\n\\![a](b)")).toBe(
      "!\\[x](file)\n\\<img>\n> \\:\\:demo{}\n- \\`\\`\\`ui\n\\\\!\\[a](b)",
    );
    expect(replyText("~~~ui\r\n```app\r\n~~~")).toBe("````\n```app\n````");
    const link = "[Guide](https://example.org/guide)";
    expect(replyText(link)).toBe(link);
    expect(replyText("!" + link)).toBe("!\\" + link);
    expect(replyText("A\n```json\n{}\n````\nB")).toBe("A\n```\n{}\n```\nB");
  });

  it("ignores repeat updates for a sent echo and a reply but shows edits", async () => {
    const h = await withChat();
    const sent = userEntry(1, "ask");
    const reply = replyEntry(2, "result: `ok`");
    h.post
      .mockResolvedValueOnce(transcript())
      .mockImplementationOnce(receipt)
      .mockResolvedValueOnce(transcript([sent, reply], 2, false))
      .mockResolvedValueOnce(
        transcript(
          [
            { ...sent, updatedSeq: "3" },
            { ...reply, updatedSeq: "4" },
          ],
          4,
          false,
        ),
      )
      .mockResolvedValueOnce(
        transcript([{ ...reply, updatedSeq: "5", text: "revised" }], 5),
      );
    await h.sendChat("ask");
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.messages()).toEqual([
      reply.text,
      "**Updated in Grok Bot**\n\nrevised",
    ]);
  });

  it("imports in conversation order, ignores internals and resumes from the last change", async () => {
    const store = new Map<string, unknown>();
    const h = await withChat(store);
    h.post
      .mockResolvedValueOnce(
        transcript(
          [
            replyEntry(2, "answer"),
            { ...replyEntry(3), kind: "event", text: "internal" },
          ],
          7,
        ),
      )
      .mockResolvedValueOnce(
        transcript(
          [
            { ...userEntry(1, "from app"), updatedSeq: "4" },
            replyEntry(5),
            replyEntry(6, direct.key),
            replyEntry(7, "```ui\nFile('hidden')\n```"),
          ],
          7,
        ),
      );
    await h.sendChat("Connect chat");
    expect(h.post.mock.calls.map(([path]) => path)).toEqual([
      base + "/entries?afterUpdatedSeq=-1",
      base + "/entries?afterUpdatedSeq=3",
    ]);
    expect(h.messages()).toEqual([
      "**You · Grok Bot**\n\n> from app",
      "answer",
      expect.stringContaining("Open in Grok Bot"),
      expect.stringContaining("hidden because"),
      "```\nFile('hidden')\n```",
    ]);
    expect(JSON.stringify([...store])).not.toMatch(
      /from app|internal|dedicated-test/,
    );
    await h.bridge.dispose?.();
    const next = await withChat(store, { ...direct, key: direct.key + "2" });
    next.post.mockResolvedValueOnce(
      transcript(
        [
          { ...replyEntry(2, "revision"), updatedSeq: "8" },
          userEntry(9, "hello"),
        ],
        9,
      ),
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(next.post.mock.calls[0][0]).toBe(
      base + "/entries?afterUpdatedSeq=7",
    );
    expect(next.messages()).toEqual([
      expect.stringContaining("Updated in Grok Bot"),
      expect.stringContaining("> hello"),
    ]);
    expect(next.emit.mock.calls[0][1][0].kind).toBe("turn.open");
    expect(next.emit.mock.calls[0][1].at(-1).status).toBe("completed");
    next.list.mockResolvedValueOnce([]);
    await vi.advanceTimersByTimeAsync(12000);
    expect(next.post).toHaveBeenCalledOnce();
  });

  it("resumes a large import after a failed page and discards a stale poll", async () => {
    const h = await withChat();
    for (let seq = 1; seq <= 10; seq++)
      h.post.mockResolvedValueOnce(
        transcript([replyEntry(seq, "row " + seq)], 11),
      );
    h.post.mockRejectedValueOnce(new Error("connection lost"));
    await h.sendChat("Connect chat");
    expect(h.messages()).toHaveLength(10);
    h.post.mockResolvedValueOnce(transcript([replyEntry(11, "last")], 11));
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.post.mock.calls.at(-1)?.[0]).toBe(
      base + "/entries?afterUpdatedSeq=10",
    );
    expect(h.messages()).toHaveLength(11);
    const pending = Promise.withResolvers<Response>();
    h.post.mockReturnValueOnce(pending.promise);
    await vi.advanceTimersByTimeAsync(12000);
    h.onChange.mock.calls[0][0]({ bots: config });
    pending.resolve(transcript([replyEntry(12, "stale")], 12));
    await tick();
    expect(h.messages().at(-1)).toBe("last");
  });

  it("sends only visible text, consumes one matching echo and waits for idle", async () => {
    const h = await withChat();
    h.post
      .mockResolvedValueOnce(transcript())
      .mockImplementationOnce(receipt)
      .mockResolvedValueOnce(transcript())
      .mockResolvedValueOnce(
        transcript(
          [
            userEntry(1, "hello"),
            userEntry(2, "hello"),
            replyEntry(3, "progress"),
          ],
          3,
          false,
        ),
      )
      .mockResolvedValueOnce(transcript([replyEntry(4, "done")], 4));
    await h.sendChat("hello");
    expect(h.post.mock.calls[1][0]).toBe(base + "/messages");
    expect(h.body(1)).toEqual({ text: "hello", messageId: expect.any(String) });
    expect(h.post.mock.calls[1][1]).toMatchObject({
      redirect: "error",
      credentials: "omit",
    });
    await vi.advanceTimersByTimeAsync(1900);
    expect(h.messages()).toEqual(["**You · Grok Bot**\n\n> hello", "progress"]);
    expect(JSON.stringify(h.emit.mock.calls)).not.toContain("turn.boundary");
    await vi.advanceTimersByTimeAsync(900);
    expect(h.messages().at(-1)).toBe("done");
    expect(h.emit.mock.calls.at(-1)?.[1].at(-1).status).toBe("completed");
  });

  it("ignores old edits for completion and handles a silent run with a normalized echo", async () => {
    const h = await withChat();
    h.post
      .mockResolvedValueOnce(transcript([replyEntry(1, "old")], 1))
      .mockImplementationOnce(receipt)
      .mockResolvedValueOnce(transcript([userEntry(2, "one\ntwo")], 2))
      .mockResolvedValueOnce(
        transcript([{ ...replyEntry(1, "edited"), updatedSeq: "3" }], 3),
      )
      .mockResolvedValueOnce(transcript([], 3, false))
      .mockResolvedValueOnce(transcript([], 3));
    await h.sendChat("one\r\ntwo");
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.messages()).toEqual(["old", expect.stringContaining("edited")]);
    expect(JSON.stringify(h.emit.mock.calls)).not.toContain("turn.boundary");
    await vi.advanceTimersByTimeAsync(1800);
    expect(h.emit.mock.calls.at(-1)?.[1].at(-1).status).toBe("completed");
  });

  it("keeps a chat available when its name matches a routine", async () => {
    const h = await withChat(new Map(), {
      ...direct,
      name: "writer",
      replaces: "",
    });
    expect(h.models.map((m) => m.displayName)).toEqual([
      "writer · Example",
      "Reader",
    ]);
  });

  it("gives authenticated tools only the reviewed context until the turn ends", async () => {
    const h = await withChat();
    h.otherProject();
    h.requestInteraction.mockResolvedValueOnce(answer("cancel"));
    await h.sendChat("check @thread:thr_b @thread:thr_b#msg=8");
    const preview =
      h.requestInteraction.mock.calls[0][0].payload.questions[0].prompt;
    expect(preview).toContain("another BB project");
    expect(preview).toContain("last reply");
    expect(preview).toContain("exact");
    expect(h.post).not.toHaveBeenCalled();
    h.post.mockResolvedValueOnce(transcript()).mockImplementationOnce(receipt);
    await h.sendChat("check @thread:thr_b @thread:thr_b#msg=8");
    const outgoing = h.body(1).text;
    expect(outgoing).toContain("check [1] [2]");
    expect(outgoing).not.toMatch(
      /thr_b|proj_notes|last reply|exact|dedicated-test/,
    );
    const ref = outgoing.match(/ref-[a-f0-9-]{36}/)[0];
    expect((await h.context(ref)).excerpts).toEqual([
      { number: 1, kind: "thread", text: "last reply" },
      { number: 2, kind: "thread", text: "exact" },
    ]);
    expect((await h.tool("bb_reply", ref, { text: "forged" })).isError).toBe(
      true,
    );
    await h.bridge.threadStop({
      threadId: "thr_a",
      providerThreadId: h.model + ".session",
      intent: "interrupt",
      activeTurnId: null,
    });
    expect((await h.tool("bb_context", ref)).isError).toBe(true);
  });

  it("requires consent even without a connector, avoids busy sends and never retries a POST", async () => {
    const h = await withChat(new Map(), { ...direct, tools: false });
    h.requestInteraction.mockResolvedValueOnce(answer("cancel"));
    await h.sendChat("check @memory:mem_1");
    await h.sendChat(direct.key);
    expect(h.post).not.toHaveBeenCalled();
    h.post
      .mockResolvedValueOnce(transcript([], -1, false))
      .mockResolvedValueOnce(transcript())
      .mockRejectedValueOnce(Error(direct.key));
    await h.sendChat("busy");
    await h.sendChat("check @memory:mem_1");
    expect(h.body(2)).toEqual({
      text: "check [1]\n\n[1] memory\nshort",
      messageId: expect.any(String),
    });
    expect(JSON.stringify(h.emit.mock.calls)).not.toContain(direct.key);
    expect(JSON.stringify(h.emit.mock.calls)).toContain("may have received");
    h.list.mockImplementation(async ({ threadIds }) => [
      {
        id: threadIds[0],
        projectId: direct.projectId,
        providerId: "rebryk-grok-bot",
        status: "error",
        archivedAt: null,
        deletedAt: null,
        visibility: "visible",
      },
    ]);
    h.post.mockResolvedValueOnce(transcript([replyEntry(1, "late reply")], 1));
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.messages()).toEqual(["late reply"]);
    expect(
      h.post.mock.calls.filter(([, options]) => options.method === "POST"),
    ).toHaveLength(1);
  });
});

async function withTools() {
  const home = "thr_a";
  const store = new Map<string, unknown>();
  const h = await withChat(store, direct, home);
  await h.admit(home, h.model);
  const call = async (name: string, args = {}) => {
    const r = await h.client.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0].text;
    if (!r.isError) return JSON.parse(text);
    expect(text).toBe("Request unavailable.");
    return null;
  };
  return { ...h, store, call };
}

async function research() {
  const h = await withTools();
  const target = h.otherProject();
  h.post.mockResolvedValueOnce(transcript()).mockImplementationOnce(receipt);
  await h.sendChat("Send findings on @memory:mem_1 to @thread:thr_b");
  const outgoing = h.body(1).text;
  expect(outgoing).toContain("bb_thread_send");
  expect(outgoing).not.toMatch(/thr_b|proj_notes/);
  const task = outgoing.match(/ref-[a-f0-9-]{36}/)[0];
  const args = {
    task,
    number: 2,
    text: "Research findings. ".repeat(500).trim(),
  };
  return { ...h, target, outgoing, args };
}

describe("Result delivery", () => {
  it("delivers one reviewed result after idle without reopening context", async () => {
    const h = await research();
    h.post.mockResolvedValueOnce(
      transcript(
        [userEntry(1, h.outgoing), replyEntry(2, "Starting research")],
        2,
      ),
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect((await h.tool("bb_context", h.args.task)).isError).toBe(true);
    expect(
      await h.call("bb_thread_read", { threadId: h.target.id }),
    ).toBeNull();
    expect(h.send).not.toHaveBeenCalled();
    const approval = Promise.withResolvers<unknown>();
    h.requestInput.mockReturnValueOnce(approval.promise);
    const { requestId } = await h.call("bb_thread_send", h.args);
    const { threadId, payload } = h.requestInput.mock.calls[0][0];
    expect(threadId).toBe("thr_a");
    expect(payload.target).toContain("@thread:thr_b");
    expect(payload.prompt.endsWith(h.args.text)).toBe(true);
    expect(await h.call("bb_thread_send", h.args)).toBeNull();
    expect(h.send).not.toHaveBeenCalled();
    h.target.status = "active";
    h.send.mockResolvedValueOnce({ delivery: "queued" });
    approval.resolve({ outcome: "submitted", value: "allow" });
    await tick();
    expect(h.send).toHaveBeenCalledExactlyOnceWith({
      threadId: "thr_b",
      senderThreadId: "thr_a",
      mode: "queue-if-active",
      input: [{ type: "text", text: payload.prompt, mentions: [] }],
    });
    expect(await h.call("bb_agent_status", { requestId })).toEqual({
      status: "queued",
    });
    expect(await h.call("bb_thread_send", h.args)).toBeNull();
  });

  it("rejects unknown destinations, memory, credentials, expiry and replay after decline", async () => {
    const h = await research();
    for (const bad of [
      { number: 1 },
      { number: 3 },
      { task: "ref-" + "0".repeat(36) },
      { text: direct.key },
      { text: h.args.task },
      { text: "test\u202e" },
    ])
      expect(await h.call("bb_thread_send", { ...h.args, ...bad })).toBeNull();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 3600_001);
    try {
      expect(await h.call("bb_thread_send", h.args)).toBeNull();
    } finally {
      vi.restoreAllMocks();
    }
    expect(h.requestInput).not.toHaveBeenCalled();
    const { requestId } = await h.call("bb_thread_send", h.args);
    await tick();
    expect(await h.call("bb_agent_status", { requestId })).toEqual({
      status: "declined",
    });
    expect(await h.call("bb_thread_send", h.args)).toBeNull();
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each(["move", "archive", "disconnect", "stop"])(
    "rechecks approval after %s",
    async (change) => {
      const h = await research();
      const approval = Promise.withResolvers<unknown>();
      h.requestInput.mockReturnValueOnce(approval.promise);
      await h.call("bb_thread_send", h.args);
      expect(h.requestInput).toHaveBeenCalledOnce();
      if (change === "move") h.target.projectId = "proj_elsewhere";
      if (change === "archive") h.target.archivedAt = 1;
      if (change === "disconnect")
        h.onChange.mock.calls[0][0]({ bots: config });
      if (change === "stop")
        await h.bridge.threadStop({
          threadId: "thr_a",
          providerThreadId: h.model + ".session",
          intent: "interrupt",
          activeTurnId: null,
        });
      approval.resolve({ outcome: "submitted", value: "allow" });
      await tick();
      expect(h.send).not.toHaveBeenCalled();
    },
  );

  it("does not grant delivery to a relayed request", async () => {
    const h = await withTools();
    h.post.mockResolvedValueOnce(transcript()).mockImplementationOnce(receipt);
    await h.sendChat("[bb message from thread:thr_c]\nSend to @thread:thr_b");
    const outgoing = h.body(1).text;
    expect(outgoing).not.toContain("bb_thread_send");
    const task = outgoing.match(/ref-[a-f0-9-]{36}/)[0];
    expect(
      await h.call("bb_thread_send", { task, number: 1, text: "Findings" }),
    ).toBeNull();
    expect(h.requestInput).not.toHaveBeenCalled();
  });
});

describe("Optional project tools", () => {
  it("authorizes each call against the live link, including outside BB turns", async () => {
    const h = await withTools();
    expect((await h.client.listTools()).tools).toHaveLength(10);
    expect(await h.call("bb_thread_search")).toEqual({
      threads: [{ threadId: "thr_b", title: "", status: "idle" }],
    });
    expect(h.list).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj_test",
        includeHidden: false,
        archived: false,
      }),
    );
    h.list.mockResolvedValueOnce([]);
    expect(await h.call("bb_memory_search")).toBeNull();
    expect(h.callRpc).not.toHaveBeenCalled();
    h.store.clear();
    expect(await h.call("bb_thread_search")).toBeNull();
    expect(await h.call("bb_agent_start", { prompt: "test" })).toBeNull();
    expect(h.requestInput).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });

  it("excludes hidden, archived, foreign, credential-bearing and Grok threads", async () => {
    const h = await withTools();
    const target = await h.get({ threadId: "thr_b" });
    const rows = [
      { ...target, title: "Draft" },
      { ...target, id: "thr_hidden", visibility: "hidden" },
      { ...target, id: "thr_old", archivedAt: 2 },
      { ...target, id: "thr_foreign", projectId: "proj_other" },
      { ...target, id: "thr_grok", providerId: "rebryk-grok-bot" },
      { ...target, id: "thr_key", title: direct.key },
    ];
    h.list.mockImplementation(async ({ threadIds }) =>
      threadIds
        ? [{ ...target, id: "thr_a", providerId: "rebryk-grok-bot" }]
        : rows,
    );
    expect((await h.call("bb_thread_search")).threads).toEqual([
      { threadId: "thr_b", title: "Draft", status: "idle" },
    ]);
    expect(
      (await h.call("bb_thread_search", { query: "OTHER" })).threads,
    ).toEqual([]);
    for (const row of rows.slice(1, 5)) {
      h.get.mockResolvedValueOnce(row);
      expect(await h.call("bb_thread_read", { threadId: row.id })).toBeNull();
    }
    expect(await h.call("bb_thread_read", { threadId: "thr_a" })).toBeNull();
    expect(h.conversationOutline).not.toHaveBeenCalled();
  });

  it("returns only visible message text and checks the full text before paging", async () => {
    const h = await withTools();
    const row = {
      threadId: "thr_b",
      role: "user",
      initiator: "user",
      messageSeq: 1,
      text: "hello",
    };
    const message = {
      ...row,
      role: "assistant",
      messageSeq: 8,
      text: "z".repeat(11999) + "🌎end",
    };
    h.message.mockResolvedValue({
      before: [
        row,
        { ...row, initiator: "agent" },
        { ...row, initiator: "system" },
        { ...row, threadId: "thr_other" },
        { ...row, text: "x".repeat(1400) + key },
      ],
      message,
    });
    const page = await h.call("bb_thread_read", { threadId: "thr_b" });
    expect(page.messages).toEqual([
      { seq: 1, role: "user", text: "hello" },
      { seq: 8, role: "assistant", text: excerpt(message.text) },
    ]);
    const args = { threadId: "thr_b", seq: 8 };
    const first = (await h.call("bb_thread_read", args)).messages[0];
    const next = (
      await h.call("bb_thread_read", { ...args, offset: first.nextOffset })
    ).messages[0];
    expect(next.text).toBe("🌎end");
    expect(first.text + next.text).toBe(message.text);
    h.message.mockResolvedValueOnce({
      before: [],
      message: { ...message, text: message.text + direct.key },
    });
    expect(
      (await h.call("bb_thread_read", { threadId: "thr_b", seq: 8 })).messages,
    ).toEqual([]);
    h.message.mockRejectedValueOnce(new Error(key));
    expect(await h.call("bb_thread_read", { threadId: "thr_b" })).toBeNull();
  });

  it("searches project and global memory without leaking hidden fields, other projects or secrets", async () => {
    const h = await withTools();
    const global = {
      id: "mem_g",
      scope: "global",
      projectId: null,
      name: "Greeting",
      summary: "Welcome",
      details: "Read this",
      tags: ["tag"],
      writeReason: "internal",
    };
    h.callRpc.mockResolvedValueOnce({
      memories: [
        global,
        { ...global, id: "mem_secret", details: key },
        { ...global, id: "mem_foreign", scope: "project", projectId: "other" },
      ],
    });
    expect(await h.call("bb_memory_search", { query: "reaD" })).toEqual({
      memories: [
        { id: "mem_g", scope: "global", name: "Greeting", summary: "Welcome" },
      ],
    });
    expect(await h.call("bb_memory_get", { id: "mem_2" })).toBeNull();
    expect((await h.call("bb_memory_get", { id: "mem_1" })).details).toBe(
      "hidden details",
    );
    h.callRpc.mockResolvedValueOnce({
      memories: [{ ...global, summary: direct.key }],
    });
    expect(await h.call("bb_memory_get", { id: "mem_g" })).toBeNull();
  });

  it("starts a child only after reviewing the exact task in BB", async () => {
    const h = await withTools();
    let approve!: (value: unknown) => void;
    h.requestInput.mockReturnValueOnce(
      new Promise((r) => {
        approve = r;
      }),
    );
    const args = { provider: "codex", prompt: "Check the build" };
    const { requestId } = await h.call("bb_agent_start", args);
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.requestInput.mock.calls[0][0]).toMatchObject({
      threadId: "thr_a",
      payload: {
        prompt: args.prompt,
        target: "Example · codex · example-model",
      },
    });
    expect((await h.call("bb_agent_start", args)).status).toBe("busy");
    expect(await h.call("bb_agent_status", { requestId })).toEqual({
      status: "pending",
    });
    approve({ outcome: "submitted", value: "allow" });
    await tick();
    expect(h.spawn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        parentThreadId: "thr_a",
        parentNotifications: "off",
        projectId: "proj_test",
        providerId: "codex",
        permissionMode: "accept-edits",
        environment: { type: "project-default" },
        model: "example-model",
        prompt: expect.stringContaining(args.prompt),
      }),
    );
    expect(await h.call("bb_agent_status", { requestId })).toEqual({
      status: "started",
      threadId: "thr_new",
    });
  });

  it("does not start an agent on cancellation, revocation or a lost binding", async () => {
    const h = await withTools();
    const args = { prompt: "Check the build" };
    expect(await h.call("bb_agent_start", { prompt: direct.key })).toBeNull();
    expect(h.requestInput).not.toHaveBeenCalled();
    const { requestId } = await h.call("bb_agent_start", args);
    await tick();
    expect(await h.call("bb_agent_status", { requestId })).toEqual({
      status: "declined",
    });
    for (const revoke of [
      () =>
        h.onChange.mock.calls[0][0]({
          bots: config,
          chats: JSON.stringify([direct]),
          toolsThread: "thr_a",
        }),
      () => h.store.clear(),
    ]) {
      let allow!: (value: unknown) => void;
      h.requestInput.mockReturnValueOnce(
        new Promise((r) => {
          allow = r;
        }),
      );
      await h.call("bb_agent_start", args);
      revoke();
      allow({ outcome: "submitted", value: "allow" });
      await tick();
    }
    expect(h.spawn).not.toHaveBeenCalled();
  });
});
