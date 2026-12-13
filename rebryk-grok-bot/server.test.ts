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
import { excerpt, parseInput } from "./context";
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
const tick = () => new Promise((resolve) => setImmediate(resolve));
const cleanup: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function setup(bots = config, store = new Map<string, unknown>()) {
  const emit = vi.fn();
  const requestInteraction = vi.fn().mockResolvedValue(answer());
  const modelsChanged = vi.fn();
  const post = vi.fn().mockImplementation(async () => new Response("ignored"));
  vi.stubGlobal("fetch", post);
  const thread = {
    projectId: "local",
    status: "idle",
    visibility: "visible",
    archivedAt: null,
    deletedAt: null,
    providerId: "test",
  };
  const get = vi.fn(async ({ threadId }) => ({ ...thread, id: threadId }));
  const providerId = "rebryk-grok-bot";
  const list = vi.fn(async ({ threadIds }) => [
    { ...thread, id: threadIds[0], providerId },
  ]);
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
        projectId: "local",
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
  const define = vi.fn(() => ({
    get: async () => ({ bots }),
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
    sdk: {
      threads: {
        get,
        list,
        send,
        wait: vi.fn(),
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
  const { botThread } = rpc.mock.calls[0][1];
  const admit = (threadId: string, model = writer.model, overrides = {}) =>
    hook.mock.calls[0][1]({
      thread: {
        ...thread,
        id: threadId,
        providerId,
        status: "pending",
        ...overrides,
      },
      requestedExecution: { providerId, model },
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
    get,
    send,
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
      bots: expect.objectContaining({ secret: true }),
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
      projectId: "local",
      name: "Writer",
      onlyBot: true,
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
        options: { model: writer.model },
      } as Turn),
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
      "````text\n" + reply.text + "\n````",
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

  it("fails closed on invalid references, credentials, other projects and cancellations", async () => {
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
    h.get.mockResolvedValueOnce({
      ...(await h.get({ threadId: "thr_a" })),
      projectId: "other",
    });
    await h.start("@thread:thr_b");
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
