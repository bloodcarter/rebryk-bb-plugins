// Optional first-time setup on the BB server. The provider itself does not
// load the agent SDK or read a developer's existing Cursor credentials.
import { Cursor } from "@cursor/sdk";

async function connect(args) {
  const { BB_SERVER_URL: server, BB_PROJECT_ID: projectId } = process.env;
  if (
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(server) ||
    !/^proj_[\w-]+$/.test(projectId)
  )
    return "Run this on the BB server with its loopback BB_SERVER_URL and BB_PROJECT_ID.";
  const names = args.filter((s) => s !== "--replace" && s !== "--tools");
  if (
    !names.length ||
    names.length > 20 ||
    new Set(names.map((n) => n.toLowerCase())).size !== names.length ||
    names.some(
      (n) =>
        !n.trim() ||
        n.trim() !== n ||
        !/^[\p{L}\p{N}_ -]{1,48}$/u.test(n) ||
        n.startsWith("--"),
    )
  )
    return 'Use node connect.mjs "Bot name" with the exact names of your bots.';
  const url = server + "/api/v1/plugins/rebryk-grok-bot/settings";
  const local = {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(10000),
  };
  const response = await fetch(url, local);
  if (!response.ok) return "Install the Grok Bot plugin on this server first.";
  const { schema, values } = await response.json();
  if (!schema?.chats?.secret || typeof values?.chats?.set !== "boolean")
    return "Update the Grok Bot plugin first.";
  if (values.chats.set && !args.includes("--replace"))
    return "Chats already configured. Use --replace with the full list to reconnect.";
  console.log(
    "Sign in to Cursor in your browser. Unknown bot names create new bots.",
  );
  const { apiKey: key } = await Cursor.auth.login({
    store: null,
    backendUrl: "https://api2.cursor.sh",
    websiteUrl: "https://cursor.com",
    apiKeyName: "BB · Grok Bot sync",
    signal: AbortSignal.timeout(240000),
    // The SDK can show its fallback login link on an interactive terminal.
    onLoginUrl: process.stderr.isTTY ? undefined : () => {},
  });
  const chats = [];
  for (const name of names) {
    const result = await fetch("https://api.cursor.com/v0/grokbot/sessions", {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name }),
      signal: AbortSignal.timeout(15000),
    });
    if (!result.ok)
      return "Grok Bot could not open this chat. Check your account.";
    const session = await result.json();
    if (
      session.name !== name ||
      !/^[\w-]{1,128}$/.test(session.id) ||
      typeof session.id !== "string"
    )
      return "Unexpected session. Check the exact name in Grok Bot.";
    chats.push({
      name,
      session: session.id,
      key,
      projectId,
      tools: args.includes("--tools"),
    });
  }
  const update = await fetch(url, {
    ...local,
    method: "PUT",
    signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ values: { chats: JSON.stringify(chats) } }),
  });
  if (!update.ok || !(await update.json()).values?.chats?.set)
    return "Could not save the chats. Check the plugin settings.";
  console.log(
    'Choose your bot in this project and send "Connect chat" to import history.',
  );
}

const error = await connect(process.argv.slice(2)).catch(
  () => "Could not connect. Check the BB server and sign-in.",
);
if (error) {
  console.error(error);
  process.exitCode = 1;
}
