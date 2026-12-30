import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, getAgentDir, InteractiveMode, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { registerRuntimeObserver } from "./runtime-observer.mjs";
import { compactSkillReferenceDisplay } from "../extensions/skill-reference-parser.ts";
import { isInitialRelease } from "./skill-context-expectations.mjs";

process.env.PI_OFFLINE = "1";
process.exit = () => {};
const cwd = process.cwd();
const agentDir = process.env.PI_CODING_AGENT_DIR ?? getAgentDir();
const logPath = join(cwd, "row8-provider.jsonl");
const record = (entry) => appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
mkdirSync(join(agentDir, "skills", "alpha"), { recursive: true });
mkdirSync(join(agentDir, "skills", "beta"), { recursive: true });
writeFileSync(join(agentDir, "skills", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: autocomplete integration\n---\nHOST ALPHA BODY SENTINEL\n");
writeFileSync(join(agentDir, "skills", "beta", "SKILL.md"), "---\nname: beta\ndescription: second integration skill\n---\nHOST BETA BODY SENTINEL\n");

class FakeTerminal {
  input; output = "";
  get columns() { return 80; } get rows() { return 24; } get kittyProtocolActive() { return false; }
  start(onInput) { this.input = onInput; } stop() {} async drainInput() {}
  write(data) { this.output += data; } moveBy() {} hideCursor() {} showCursor() {} clearLine() {} clearFromCursor() {} clearScreen() {} setTitle() {} setProgress() {} setProgramStatus() {}
  send(data) { assert.ok(this.input); this.input(data); }
  type(text) { for (const c of text) this.send(c); }
}
const lastUserMessage = (call) => JSON.stringify(call.messages.filter((message) => message.role === "user").at(-1));
const occurrences = (text, needle) => text.split(needle).length - 1;
let providerGate;
async function waitFor(predicate, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    let entries = [];
    try { entries = readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse); } catch {}
    if (predicate(entries)) return entries;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
modelRuntime.registerProvider("row8-fake", {
  name: "Row8 fake", api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "fake-only",
  models: [{ id: "probe", name: "Probe", api: "openai-completions", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false, contextWindow: 8192, maxTokens: 32 }],
  streamSimple(model, context) {
    record({ type: "provider", messages: context.messages });
    const stream = createAssistantMessageEventStream();
    const reply = { role: "assistant", content: [{ type: "text", text: "offline fake" }], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() };
    // A set gate keeps the turn streaming so that further input is queued.
    if (providerGate) providerGate.then(() => stream.end(reply));
    else stream.end(reply);
    return stream;
  },
});
const createRuntime = async ({ cwd: sessionCwd, agentDir: sessionAgentDir, sessionManager }) => {
  const services = await createAgentSessionServices({ cwd: sessionCwd, agentDir: sessionAgentDir, modelRuntime, resourceLoaderOptions: { extensionFactories: [(pi) => registerRuntimeObserver(pi, record)] } });
  return { ...(await createAgentSessionFromServices({ services, sessionManager, model: modelRuntime.getModel("row8-fake", "probe"), noTools: "all" })), services };
};
const sessionManager = SessionManager.inMemory(cwd);
const runtime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir, sessionManager });
const terminal = new FakeTerminal();
const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular", quietStartup: true });
mode.run();
try {
  // Keys typed before session_start installs the provider never open the picker.
  await waitFor(() => mode.editor.autocompleteTriggerCharacters.includes(":"), "autocomplete provider");
  if (!isInitialRelease(process.argv[2] ?? cwd)) {
    terminal.type(":al");
    await waitFor(() => mode.editor.isShowingAutocomplete(), "skill picker");
    // No await: Tab arrives while the list still belongs to ":al".
    terminal.type("p");
    terminal.send("\t");
    assert.equal(mode.editor.getText(), "[[skill:alpha]]", "Tab right after typing completes the current skill token");
    mode.editor.setText("");
  }
  terminal.type(":alpha");
  await waitFor(() => mode.editor.isShowingAutocomplete(), "skill picker");
  terminal.send("\t");
  terminal.type(" [[skill:beta]]");
  terminal.send("\r");
  const entries = await waitFor((items) => items.some((entry) => entry.type === "provider"), "fake provider request");
  const userMessages = entries.find((entry) => entry.type === "provider").messages.filter((message) => message.role === "user");
  const content = JSON.stringify(userMessages);
  const userText = userMessages.flatMap((message) => message.content.filter((part) => part.type === "text").map((part) => part.text)).join("\n");
  if (!isInitialRelease(process.argv[2] ?? cwd)) {
    assert.match(compactSkillReferenceDisplay(userText), /Skills loaded: `?alpha`?, `?beta`?/);
    assert.equal(runtime.session.extensionRunner.getMarkdownTransformers().length, 1, "real session registered the user Markdown transformer");
  }
  assert.ok(content.includes("[[skill:alpha]]"), "real TUI Tab selection inserts the explicit skill reference");
  assert.ok(content.includes("HOST ALPHA BODY SENTINEL"), "the submitted reference loads its registered full skill body");
  assert.ok(content.includes("HOST BETA BODY SENTINEL"), "second full body also reaches the provider");
  if (!isInitialRelease(process.argv[2] ?? cwd)) {
    assert.match(terminal.output, /Skills loaded:.*alpha.*beta/,  `real interactive transcript renders ordered compact names; output=${terminal.output.slice(-3000)}`);
    assert.ok(!terminal.output.includes("HOST ALPHA BODY SENTINEL") && !terminal.output.includes("HOST BETA BODY SENTINEL"), "real interactive transcript does not dump complete skill bodies");
  }
  console.log("PASS real Pi InteractiveMode autocomplete renders compact skill summaries while submitting full bodies to the fake provider");
} finally {
  terminal.send("\x03"); await new Promise((resolve) => setTimeout(resolve, 30)); terminal.send("\x03");
  await runtime.dispose();
}

const restoredRuntime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir, sessionManager });
const restoredTerminal = new FakeTerminal();
const restoredMode = new InteractiveMode(restoredRuntime, { terminal: restoredTerminal, tuiMode: "regular", quietStartup: true });
restoredMode.run();
try {
  await waitFor(() => restoredTerminal.output.includes("offline fake"), "restored transcript");
  const restoredOutput = restoredTerminal.output;
  if (!isInitialRelease(process.argv[2] ?? cwd)) {
    assert.match(restoredOutput, /Skills loaded:.*alpha.*beta/,  "session-restored user message compacts from persisted framing");
    assert.ok(!restoredTerminal.output.includes("HOST ALPHA BODY SENTINEL") && !restoredTerminal.output.includes("HOST BETA BODY SENTINEL"), "restored TUI omits stored skill bodies too");
    console.log("PASS restored Pi session renders compact skill names from stored full-body messages");

    const assertLoadedOnce = (message, names, label) => {
      for (const name of names) {
        assert.ok(message.includes(`[[skill:${name}]]`), `${label} keeps the ${name} reference`);
        assert.equal(occurrences(message, `HOST ${name.toUpperCase()} BODY SENTINEL`), 1, `${label} carries the ${name} body exactly once`);
      }
    };
    const providerCalls = () => readFileSync(logPath, "utf8").trim().split("\n").map(JSON.parse).filter((entry) => entry.type === "provider");
    const waitForCalls = async (count, label) => (await waitFor((items) => items.filter((entry) => entry.type === "provider").length >= count, label)).filter((entry) => entry.type === "provider");

    const beforeReplay = providerCalls().length;
    restoredTerminal.send("\x1b[A");
    assert.ok(restoredMode.editor.getExpandedText().includes("[[skill:alpha]]"), "Up recalls the restored prompt");
    restoredTerminal.send("\r");
    const replayed = await waitForCalls(beforeReplay + 1, "restored history resubmission");
    assertLoadedOnce(lastUserMessage(replayed.at(-1)), ["alpha", "beta"], "resubmitted restored history");
    console.log("PASS resubmitting restored history loads each skill body once");

    // Queue drafts behind a held turn, restore them with Alt+Up, then resubmit the restored text.
    const resubmitQueued = async (drafts, edit) => {
      await waitFor(() => !restoredRuntime.session.isStreaming, "idle session");
      const before = providerCalls().length;
      let release;
      providerGate = new Promise((resolve) => { release = resolve; });
      restoredTerminal.type("hold");
      restoredTerminal.send("\r");
      await waitForCalls(before + 1, "held turn");
      for (const [index, draft] of drafts.entries()) {
        restoredTerminal.type(draft);
        restoredTerminal.send("\r");
        await waitFor(() => restoredRuntime.session.pendingMessageCount === index + 1, `queued message ${index + 1}`);
      }
      restoredTerminal.send("\x1b[1;3A"); // alt+up: app.message.dequeue
      assert.equal(restoredRuntime.session.pendingMessageCount, 0, "dequeue restores the queued messages to the editor");
      const restored = restoredMode.editor.getExpandedText();
      restoredTerminal.type(edit);
      restoredTerminal.send("\r");
      await waitFor(() => restoredRuntime.session.pendingMessageCount === 1, "requeued message");
      providerGate = undefined;
      release();
      const calls = await waitForCalls(before + 2, "resubmitted queue delivery");
      return { restored, delivered: lastUserMessage(calls.at(-1)) };
    };

    const edited = await resubmitQueued(["queued [[skill:alpha]]"], " edited");
    assert.ok(edited.delivered.includes("queued") && edited.delivered.includes("edited"), "the edited queued message reaches the provider");
    assertLoadedOnce(edited.delivered, ["alpha"], "edited queued message");
    console.log("PASS editing a queued message loads its skill body once");

    const joined = await resubmitQueued(["plain first", "/skill:alpha go [[skill:alpha]] [[skill:beta]]"], "");
    // Pi expands the native command before queueing, so restoring moves its block away from the message start.
    assert.match(joined.restored, /^plain first\n\n<skill name="alpha" location="/, "Alt+Up restores the queued messages in Pi's expanded shape");
    assert.ok(joined.delivered.includes("plain first"), "the first queued message reaches the provider");
    assertLoadedOnce(joined.delivered, ["alpha", "beta"], "resubmitted joined queue");
    console.log("PASS resubmitting a restored two-message queue loads each skill body once");
  }
} finally {
  restoredTerminal.send("\x03"); await new Promise((resolve) => setTimeout(resolve, 30)); restoredTerminal.send("\x03");
  await restoredRuntime.dispose();
}
