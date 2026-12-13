import {
  experimental_Icon as Icon,
  experimental_useActiveComposer,
  experimental_useSidebarThreads,
  useBbNavigate,
  useComposer,
  type PluginComposerApi,
  useRpc,
  type PluginAppBuilder,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { rpcContract } from "./server";

export const providerId = "rebryk-grok-bot";
const modes = {
  create: "New Grok Bot",
  connect: "Connect existing bot",
};
type Mode = keyof typeof modes;

type MenuProps = { composer: PluginComposerApi | null };
function Setup({
  mode,
  back,
  composer,
}: MenuProps & { mode: Mode; back: () => void }) {
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const { projects } = experimental_useSidebarThreads();
  const [project, setProject] = useState(composer?.scope.projectId || "");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const connect = mode === "connect";
  const valid = /^[\p{L}\p{N}_ -]{1,48}$/u.test(name.trim());
  const field =
    "h-9 w-full rounded-md border border-input bg-background px-2 text-[16px] md:text-sm";
  const ready =
    !busy &&
    valid &&
    (!connect || confirmed) &&
    projects.some((p) => p.id === project);
  async function submit() {
    if (!ready) return;
    setBusy(true);
    setError("");
    try {
      const result = await rpc.call("addBot", {
        name: name.trim(),
        projectId: project,
        mode,
      });
      if ("error" in result) setError(result.error);
      else {
        composer?.experimental_closePopup();
        navigate.toThread(result.threadId);
      }
    } catch {
      setError("Check Grok Bot and your BB connection before trying again.");
    } finally {
      setBusy(false);
    }
  }
  // The composer popup already lives in a form. Never submit the draft.
  return (
    <div
      className="flex max-h-[45dvh] min-w-0 flex-col gap-2 overflow-y-auto p-1 text-sm"
      onKeyDown={(e) => {
        if (e.key !== "Escape") e.stopPropagation();
        if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
          e.preventDefault();
          if (!e.nativeEvent.isComposing) void submit();
        }
      }}
    >
      <strong className="font-medium">{modes[mode]}</strong>
      <label className="grid gap-1 text-xs">
        {connect ? "Exact name in Grok" : "Bot name"}
        <input
          autoFocus
          autoComplete="off"
          className={field}
          value={name}
          maxLength={48}
          disabled={busy}
          placeholder="Marketing"
          onChange={(e) => {
            setName(e.target.value);
            setConfirmed(false);
            setError("");
          }}
        />
      </label>
      <label className="grid gap-1 text-xs">
        BB project
        <select
          className={field}
          value={project}
          disabled={busy}
          onChange={(e) => {
            setProject(e.target.value);
            setConfirmed(false);
            setError("");
          }}
        >
          <option value="" disabled>
            Choose a project
          </option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <p className="text-xs text-muted-foreground">
        {connect
          ? "BB imports the conversation into this project. Anyone with access to this BB server can read it."
          : "Creates a bot in Grok and a synced thread here. Set its picture and color in Grok."}
      </p>
      {connect && (
        <label className="flex items-start gap-2 text-xs">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
            disabled={busy}
          />
          I checked the name. If it’s new, Grok will create an empty bot.
        </label>
      )}
      {name && !valid && (
        <p className="text-xs">
          Use letters, numbers, spaces, hyphens or underscores.
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={back}
          className="cursor-pointer rounded-md border px-3 py-2"
        >
          Back
        </button>
        <button
          type="button"
          disabled={!ready}
          onClick={submit}
          className="cursor-pointer rounded-md bg-foreground px-3 py-2 text-background disabled:opacity-50"
        >
          {busy ? "Opening…" : connect ? "Connect" : "Create"}
        </button>
      </div>
    </div>
  );
}

function BotMenu({ composer }: MenuProps) {
  const [mode, setMode] = useState<Mode>();
  if (mode)
    return (
      <Setup composer={composer} mode={mode} back={() => setMode(undefined)} />
    );
  return (
    <>
      {(["create", "connect"] as const).map((key) => (
        <button
          key={key}
          type="button"
          onClick={() => setMode(key)}
          className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:bg-accent max-md:pointer-coarse:py-3"
        >
          <Icon
            name={key === "create" ? "Plus" : "Link"}
            aria-hidden
            className="size-4"
          />
          {modes[key]}
        </button>
      ))}
    </>
  );
}

// BB has no picker footer slot. Extend only the open Grok tab, leaving the
// native model buttons, shortcuts and other providers entirely to BB.
function PickerActions() {
  return <BotMenu composer={experimental_useActiveComposer()} />;
}

function PickerFooter() {
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  useEffect(() => {
    function sync() {
      const tab = document.querySelector(
        '[data-bb-plugin="bb--composer"][role="dialog"][data-state="open"] [aria-label="Providers"] button[title="Grok Bot"][aria-pressed="true"]',
      );
      const group = tab
        ?.closest('[role="dialog"]')
        ?.querySelector('[role="radiogroup"][aria-label="Reasoning"]');
      setPanel(group?.childElementCount === 1 ? group.parentElement : null);
    }
    const observer = new MutationObserver((changes) => {
      if (
        changes.some(
          ({ target }) =>
            target === document.body ||
            (target instanceof Element && target.closest('[role="dialog"]')),
        )
      )
        sync();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributeFilter: ["aria-pressed", "data-state"],
    });
    sync();
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!panel) return;
    // Preserve BB's text node and all native controls across tab changes.
    const title =
      panel.parentElement?.firstElementChild?.firstElementChild?.firstChild;
    const label = title?.nodeValue === "Model" ? title : null;
    const search = panel
      .closest('[role="dialog"]')
      ?.querySelector<HTMLInputElement>(
        'input[placeholder="Search models"][aria-label="Search models"]',
      );
    const group = panel.querySelector<HTMLElement>('[aria-label="Reasoning"]');
    const heading = group?.previousElementSibling;
    if (label) label.nodeValue = "Grok Bots";
    if (search) search.placeholder = search.ariaLabel = "Search bots";
    group?.classList.add("grok-bot-default");
    if (heading?.textContent === "Reasoning")
      heading.classList.add("grok-bot-default");
    return () => {
      if (label?.nodeValue === "Grok Bots") label.nodeValue = "Model";
      if (search?.placeholder === "Search bots")
        search.placeholder = search.ariaLabel = "Search models";
      group?.classList.remove("grok-bot-default");
      heading?.classList.remove("grok-bot-default");
    };
  }, [panel]);
  return (
    panel &&
    createPortal(
      <div data-bb-plugin-root="" data-bb-plugin={providerId}>
        <PickerActions />
      </div>,
      panel,
    )
  );
}

export function registerPicker(app: PluginAppBuilder) {
  app.slots.experimental_providerIcon({
    providerKind: "agent",
    providerId,
    icon: ({ className }) => (
      <Icon name={providerId + "/mark"} className={className} />
    ),
  });
  // A sidebar can cache its generic fallback after a failed provider-logo
  // request. Use the plugin's own icon even in that case.
  app.contentScripts.register({
    id: "bot-styles",
    mount() {
      const style = document.createElement("style");
      style.textContent = `
        .grok-bot-default { display: none !important; }
        [data-sidebar-thread-id] svg[data-icon="Bot"][aria-label="${providerId}"] {
          background: currentColor;
          mask: url("/api/v1/plugins/${providerId}/assets/icons/mark.svg") center / contain no-repeat;
        }
        [data-sidebar-thread-id] svg[data-icon="Bot"][aria-label="${providerId}"] > * { display: none; }`;
      document.head.append(style);
      return () => style.remove();
    },
  });
  app.slots.experimental_appOverlay({ id: "picker", component: PickerFooter });
  app.composer.customize({
    id: "bot-setup",
    scopes: ["new-thread", "thread"],
    plusMenu: [
      {
        id: "bots",
        label: "Grok Bots",
        run({ composer }) {
          composer.experimental_openPopup("bots");
        },
      },
    ],
    experimental_popups: [
      {
        id: "bots",
        label: "Grok Bots",
        component: function Popup() {
          return (
            <div className="mx-auto max-h-[70dvh] max-w-96 overflow-y-auto p-2">
              <BotMenu composer={useComposer()} />
            </div>
          );
        },
      },
    ],
  });
}
