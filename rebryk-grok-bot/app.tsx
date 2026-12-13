import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_useSidebarThreads,
  experimental_useThread,
  Markdown,
  useBbNavigate,
  useComposer,
  useRpc,
  useSidebarThreadDraft,
  type PluginComposerApi,
  type PluginPendingInteractionProps,
  type PluginRpcResult,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo, useRef, useState } from "react";
import { replyText } from "./format";
import type { rpcContract } from "./server";

type Target = NonNullable<PluginRpcResult<typeof rpcContract.botThread>> & {
  model: string;
};
const providerId = "rebryk-grok-bot";

// Only the explicit Move draft action carries text across navigation. Keep the
// original until BB has mounted the right composer and accepted the draft.
let pending:
  | {
      target: Target;
      source: PluginComposerApi;
      draft: PluginComposerApi["draft"];
    }
  | undefined;

function ReceiveDraft() {
  const composer = useComposer();
  const { scope, selection } = composer;
  useEffect(() => {
    if (
      !pending ||
      scope.kind !== "thread" ||
      pending.target.threadId !== scope.threadId ||
      selection?.model !== pending.target.model ||
      selection.providerId !== providerId
    )
      return;
    const { target, source, draft } = pending;
    pending = undefined;
    if (
      target.projectId !== scope.projectId ||
      source.scope.projectId !== scope.projectId ||
      source.draft !== draft ||
      source.isSubmitting ||
      !composer.isEmpty ||
      composer.isSubmitting
    )
      return;
    composer.replace(draft);
    source.replace({ text: "", mentions: [] });
    composer.focus();
  }, [composer, scope, selection]);
  return null;
}

function Continue({ target }: { target: Target }) {
  const composer = useComposer();
  const navigate = useBbNavigate();
  const { hasUnsubmittedDraft } = useSidebarThreadDraft(target.threadId);
  const move =
    !composer.isEmpty &&
    !composer.attachmentCount &&
    !hasUnsubmittedDraft &&
    composer.scope.projectId === target.projectId;
  function open() {
    if (move) {
      const transfer = {
        target,
        source: composer,
        draft: composer.draft,
      };
      pending = transfer;
      setTimeout(() => {
        if (pending === transfer) pending = undefined;
      }, 5000);
    }
    navigate.toThread(target.threadId);
  }
  return (
    <button
      type="button"
      className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-sm font-medium"
      disabled={composer.isSubmitting}
      onClick={open}
    >
      <span>
        {move ? "Move draft to" : "Continue with"} {target.name}
        {!move && !composer.isEmpty && " · Keep draft here"}
      </span>
      <Icon name="ArrowUpRight" className="size-4 shrink-0" aria-hidden />
    </button>
  );
}

function BotThread() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { selection } = composer;
  const model =
    selection?.providerId === providerId ? selection.model : undefined;
  const previous = useRef(selection);
  const [target, setTarget] = useState<Target | null>(null);
  const { threads } = experimental_useSidebarThreads({
    experimental_enabled: !!model,
  });
  // Refresh when a different device creates, archives or deletes a bot thread.
  const active = useMemo(
    () =>
      model &&
      threads
        .filter((t) => t.providerId === providerId)
        .map((t) => t.id)
        .sort()
        .join(),
    [model, threads],
  );
  useEffect(() => {
    const last = previous.current;
    previous.current = composer.selection;
    setTarget(null);
    if (!model) return;
    let cancelled = false;
    void rpc.call("botThread", model).then(
      (result) => {
        if (cancelled || !result || composer.selection?.model !== model) return;
        // Selecting the provider tab previews the first bot. Leave the picker
        // open for a choice, and never redirect on a remembered default.
        const picked =
          last?.providerId === providerId
            ? last.model && last.model !== model
            : last?.providerId && result.onlyBot;
        if (
          picked &&
          composer.isEmpty &&
          !composer.isSubmitting &&
          composer.scope.projectId === result.projectId
        )
          navigate.toThread(result.threadId);
        else setTarget({ ...result, model });
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [model, active, rpc, composer, navigate]);
  return model && target?.model === model ? (
    <Continue target={target} />
  ) : null;
}

function ReviewRequest({
  interaction,
  submit,
  cancel,
}: PluginPendingInteractionProps) {
  const [busy, setBusy] = useState(false);
  const { target, prompt, send } = interaction.payload as {
    target: string;
    prompt: string;
    send: boolean;
  };
  function answer(action: () => Promise<void>) {
    setBusy(true);
    void action().catch(() => setBusy(false));
  }
  return (
    <div className="flex min-w-0 flex-col gap-2 p-2 text-sm">
      <strong style={{ overflowWrap: "anywhere" }}>{target}</strong>
      <div
        className="whitespace-pre-wrap rounded-md border border-border p-2"
        style={{
          overflowWrap: "anywhere",
          maxHeight: "18dvh",
          overflowY: "auto",
        }}
      >
        {prompt}
      </div>
      <div className="text-xs text-muted-foreground">
        {send
          ? "Starts a turn or queues it if busy. The agent keeps its permissions and can incur costs."
          : "Uses the project's default environment. The agent can edit files, access other data and incur costs. Grok can read its conversation."}
      </div>
      <div className="flex justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => answer(cancel)}
          className="cursor-pointer rounded-md border border-border px-3 py-2"
        >
          Decline
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => answer(() => submit("allow"))}
          className="cursor-pointer rounded-md bg-foreground px-3 py-2 text-background"
        >
          {send ? "Send once" : "Start once"}
        </button>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  // Older synced replies were stored as a single text fence. Leave the
  // history intact and let BB render its usual code block everywhere else.
  app.slots.experimental_codeFenceRenderer({
    id: "legacy-reply",
    languages: ["text"],
    component: function LegacyReply({ message, code, Original }) {
      const { thread } = experimental_useThread(message.threadId);
      return thread?.providerId === providerId ? (
        <Markdown content={replyText(code)} />
      ) : (
        <Original />
      );
    },
  });
  app.slots.pendingInteraction({ id: "start-agent", component: ReviewRequest });
  app.composer.customize({
    id: "bot-thread",
    scopes: ["new-thread"],
    banners: [{ id: "continue", component: BotThread }],
  });
  app.composer.customize({
    id: "bot-draft",
    scopes: ["thread"],
    banners: [{ id: "receive", chrome: "bare", component: ReceiveDraft }],
  });
});
