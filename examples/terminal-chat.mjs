import { createInterface } from "node:readline";
import { MODEL_HELP, modelFromEnv, openMemory } from "xavier/local";

const user = "me";
const model = modelFromEnv();
if (!model) {
  console.error(`This example needs a model: ${MODEL_HELP}`);
  process.exit(1);
}

const persona =
  "You are the user's personal assistant, in a terminal chat. Be brief and warm, in plain text. " +
  "Memory saves facts and reminders from this chat by itself. To forget something, the user types /memory, then /forget <id>.";
const history = [];
const sessionId = `chat-${crypto.randomUUID()}`;
const terminal = createInterface({ input: process.stdin, output: process.stdout, prompt: "you > " });
const say = (text) => {
  console.log(text);
  terminal.prompt(true);
};

const memory = await openMemory({
  model,
  notifications: { deliveryHours: { from: "00:00", to: "23:59" }, perDay: 50 },
  onNotification: (text) => {
    history.push({ role: "assistant", content: text });
    say(`xavier > ${text}`);
  },
});
const known = async () => (await memory.browse({ user, status: "active", limit: 100 })).items;
const seen = new Set((await known()).map((e) => e.id));

async function reply(text) {
  await memory.sessions.log(sessionId, { role: "user", content: text, user });
  history.push({ role: "user", content: text });
  const memoryBlock = await memory.prompt({ user, message: text, tools: false });
  const answer = String(await model.generate({ system: `${persona}\n\n${memoryBlock}`, messages: history.slice(-40) }));
  history.push({ role: "assistant", content: answer });
  await memory.sessions.log(sessionId, { role: "assistant", content: answer, user });
  say(`xavier > ${answer}`);
  await memory.idle();
  for (const e of await known()) {
    if (!seen.has(e.id)) say(`  + remembered: ${e.text}`);
    seen.add(e.id);
  }
}

say("Tell me about yourself, or ask me to remind you of something. /memory, /forget <id>, /quit.");
for await (const line of terminal) {
  const [command, id] = line.trim().split(/\s+/);
  try {
    if (command === "/quit") break;
    if (command === "/memory") say((await known()).map((e) => `  ${e.id}  ${e.text}`).join("\n") || "  Nothing yet.");
    else if (command === "/forget" && id) say((await memory.forget(id), "  Forgotten."));
    else if (line.trim()) await reply(line.trim());
    else terminal.prompt();
  } catch (err) {
    say(err instanceof Error ? err.message : String(err));
  }
}
terminal.close();
await memory.sessions.end(sessionId);
