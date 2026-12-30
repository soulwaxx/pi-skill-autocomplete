import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { isInitialRelease } from "./skill-context-expectations.mjs";

const extensionPath = process.argv[2];
if (!extensionPath) throw new Error("skill autocomplete extension path required");
const { default: skillAutocompleteExtension } = await import(pathToFileURL(extensionPath));
const initialRelease = isInitialRelease(dirname(dirname(extensionPath)));
const controller = new AbortController();

async function createProvider(skills, { fileCompletionHook = true } = {}) {
  const delegated = { items: [{ value: "delegated", label: "delegated" }], prefix: "" };
  let wrappedSearches = 0;
  let wrapper;
  let providerInstallations = 0;
  let commandQueries = 0;
  const current = {
    triggerCharacters: ["@"],
    async getSuggestions() { wrappedSearches++; return delegated; },
    applyCompletion() { return { lines: ["delegated"], cursorLine: 0, cursorCol: 9 }; },
    ...(fileCompletionHook ? { shouldTriggerFileCompletion() { return true; } } : {}),
  };
  const handlers = new Map();
  const pi = {
    on(event, handler) { handlers.set(event, handler); },
    registerMarkdownTransformer(handler, options) { this.markdownTransformer = handler; this.markdownTransformerOptions = options; },
    getCommands() {
      commandQueries++;
      return (typeof skills === "function" ? skills() : skills).map(({ name, description = "", source = "skill", path = `/skills/${name}/SKILL.md` }) => ({ name: `skill:${name}`, description, source, sourceInfo: { path } }));
    },
  };
  const ctx = {
    mode: "tui",
    ui: { addAutocompleteProvider(factory) { providerInstallations++; wrapper = factory; } },
  };
  skillAutocompleteExtension(pi);
  await handlers.get("session_start")({}, ctx);
  return { provider: wrapper(current), delegated, handlers, ctx, current, pi, get commandQueries() { return commandQueries; }, get providerInstallations() { return providerInstallations; }, get wrappedSearches() { return wrappedSearches; } };
}

const query = async (provider, text, col = text.length, options = {}) =>
  provider.getSuggestions([text], 0, col, { signal: options.signal ?? controller.signal, force: options.force ?? false });

test("uses live public skill registry including explicit-only skills, without wrapped searches", async () => {
  const { provider, wrappedSearches } = await createProvider([
    { name: "code-review", description: "Review code" },
    { name: "hidden", source: "skill" },
    { name: "not-a-skill", source: "prompt" },
  ]);
  assert.deepEqual((await query(provider, ":")).items.map((item) => item.value), ["code-review", "hidden"]);
  assert.equal(wrappedSearches, 0);
});

test("ranks exact, prefix, substring, fuzzy name, then description with alphabetical ties", async () => {
  const { provider } = await createProvider([
    { name: "zeta", description: "needle" },
    { name: "needle-exact", description: "" },
    { name: "xneedle", description: "" },
    { name: "needle", description: "" },
    { name: "a-n-e-e-d-l-e", description: "" },
    { name: "needle-alpha", description: "" },
    { name: "desc-b", description: "needle" },
    { name: "desc-a", description: "needle" },
  ]);
  assert.deepEqual((await query(provider, ":Needle")).items.map(({ value }) => value), [
    "needle", "needle-alpha", "needle-exact", "xneedle", "a-n-e-e-d-l-e", "desc-a", "desc-b", "zeta",
  ]);
});

test("matches full descriptions while displaying a truncated description", async () => {
  const long = `short ${"x".repeat(90)} secretword`;
  const { provider } = await createProvider([{ name: "item", description: long }]);
  const item = (await query(provider, ":secretword")).items[0];
  assert.equal(item.value, "item");
  assert.ok(item.description.length <= 60);
  assert.ok(!item.description.includes("secretword"));
});

test("inserts explicit references and preserves suffix and other lines", async () => {
  const { provider } = await createProvider([{ name: "code-review" }]);
  const suggestions = await provider.getSuggestions(["before :code-review after", "suffix"], 0, 19, { signal: controller.signal, force: false });
  const result = provider.applyCompletion(["before :code-review after", "suffix"], 0, 19, suggestions.items[0], suggestions.prefix);
  assert.deepEqual(result.lines, ["before [[skill:code-review]] after", "suffix"]);
});

test("delegates non-skill autocomplete and file completion unchanged", async () => {
  const result = await createProvider([{ name: "x" }]);
  const { provider, delegated } = result;
  assert.equal(await query(provider, "@file"), delegated);
  assert.deepEqual(provider.applyCompletion(["@file"], 0, 5, { value: "file", label: "file" }, "@file"), { lines: ["delegated"], cursorLine: 0, cursorCol: 9 });
  assert.equal(provider.shouldTriggerFileCompletion(["@file"], 0, 5), true);
  assert.equal(result.wrappedSearches, 1);
});

test("defaults missing file-completion hooks according to retained package identity", async () => {
  const result = await createProvider([{ name: "x" }], { fileCompletionHook: false });
  const { provider, delegated } = result;
  assert.equal(provider.shouldTriggerFileCompletion(["@file"], 0, 5), !initialRelease);
  assert.equal(await query(provider, "@file"), delegated);
  assert.deepEqual(provider.applyCompletion(["@file"], 0, 5, { value: "file", label: "file" }, "@file"), {
    lines: ["delegated"], cursorLine: 0, cursorCol: 9,
  });
  assert.equal(result.wrappedSearches, 1);
});

test("excludes URL, time, key:value, punctuation, file, and double colons", async () => {
  // Descriptions containing the punctuation must not turn these into matches.
  const { provider, delegated } = await createProvider([{ name: "anything", description: "a :) :: :-( :src/x :a,b code. etc: (x) ) : _" }]);
  for (const text of [
    "http://host:x", "see :https://host", "12:30", "key:value", "std::vec", "a ::", "a ::vec",
    ":)", ":-)", ":(", ":_", ":.", ": x", ":src/x", "C:\\dir", "file.ts:12", ":code.", ":a,b", ":etc:", ":x)",
  ]) {
    for (const force of [false, true]) {
      assert.equal(await query(provider, text, text.length, { force }), delegated, `${text} force=${force}`);
    }
  }
});

test("completes names beyond the conforming grammar and keeps punctuated queries to names", async (t) => {
  if (initialRelease) return t.skip("initial release matches only letters, digits, and hyphens");
  const { provider } = await createProvider([
    { name: "code_review" }, { name: "wiki.vault" }, { name: "ns:tool" }, { name: "other", description: "code_ wiki. ns:" },
  ]);
  for (const [typed, name] of [["code_", "code_review"], ["wiki.v", "wiki.vault"], ["ns:", "ns:tool"], ["ns:tool", "ns:tool"]]) {
    const text = `(:${typed}`;
    const suggestions = await query(provider, text);
    assert.deepEqual(suggestions.items.map(({ value }) => value), [name], typed);
    assert.equal(suggestions.prefix, typed);
    assert.deepEqual(provider.applyCompletion([text], 0, text.length, suggestions.items[0], typed).lines, [`([[skill:${name}]]`]);
  }
});

test("aborted requests delegate", async () => {
  const { provider, delegated } = await createProvider([{ name: "anything" }]);
  const beforeAbort = new AbortController(); beforeAbort.abort();
  assert.equal(await query(provider, ":", 1, { signal: beforeAbort.signal }), delegated);
});

test("completion ownership uses item identity; foreign same-name items delegate", async () => {
  const { provider } = await createProvider([{ name: "same" }]);
  const ownedItem = (await query(provider, ":same")).items[0];
  assert.equal(provider.applyCompletion([":same"], 0, 5, { ...ownedItem }, "same").lines[0], "delegated");
  assert.equal(provider.applyCompletion([":same"], 0, 5, ownedItem, "same").lines[0], "[[skill:same]]");
});

test("applies an owned stale item to the updated token after its request is cancelled", async (t) => {
  if (initialRelease) return t.skip("initial release delegates stale items");
  const { provider } = await createProvider([{ name: "code-review", description: "Audit changes" }]);
  const request = new AbortController();
  const [item] = (await query(provider, ":c", 2, { signal: request.signal })).items;
  request.abort();
  // Pi 1.12 passes the token as it is now as the prefix, and a newer request may already have started.
  await query(provider, "@anything");
  for (const prefix of ["", "cod", "audit"]) {
    const text = `see :${prefix} now`;
    const col = 5 + prefix.length;
    assert.deepEqual(provider.applyCompletion(["first", text], 1, col, item, prefix), {
      lines: ["first", "see [[skill:code-review]] now"], cursorLine: 1, cursorCol: "see [[skill:code-review]]".length,
    });
  }
});

test("never delegates an owned item when the current token is unsuitable", async (t) => {
  if (initialRelease) return t.skip("initial release delegates stale items");
  const { provider } = await createProvider([{ name: "same" }]);
  const [item] = (await query(provider, ":same")).items;
  for (const [text, prefix] of [
    [":other", "other"], // item no longer matches
    [":sam", "same"], // prefix does not describe the token
    ["key:same", "same"], // not at a token boundary
    [":same ", "same "], // cursor left the token
    ["", ""],
  ]) {
    assert.deepEqual(provider.applyCompletion([text], 0, text.length, item, prefix), { lines: [text], cursorLine: 0, cursorCol: text.length }, text);
  }
});

test("delegates slash completion and supports forced empty and bare-colon results", async () => {
  const { provider, delegated } = await createProvider([{ name: "beta" }, { name: "alpha" }]);
  assert.equal(await query(provider, "/command"), delegated);
  assert.deepEqual((await query(provider, ":")).items.map(({ value }) => value), ["alpha", "beta"]);
  assert.deepEqual((await query(provider, ":absent", 8, { force: true })).items, []);
});

test("session lifecycle installs once per runtime and permits installation after shutdown", async () => {
  const fixture = await createProvider([{ name: "alpha" }]);
  await fixture.handlers.get("session_start")({}, fixture.ctx);
  assert.equal(fixture.providerInstallations, 1);
  await fixture.handlers.get("session_shutdown")();
  await fixture.handlers.get("session_start")({}, fixture.ctx);
  assert.equal(fixture.providerInstallations, 2);
});

test("registry is queried afresh on every completion request", async () => {
  let skills = [{ name: "before" }];
  const { provider } = await createProvider(() => skills);
  assert.deepEqual((await query(provider, ":")).items.map((item) => item.value), ["before"]);
  skills = [{ name: "after" }];
  assert.deepEqual((await query(provider, ":")).items.map((item) => item.value), ["after"]);
});

test("limits the display transformer to user messages", async (t) => {
  if (initialRelease) return t.skip("initial release has no transformer");
  const { pi } = await createProvider([]);
  assert.deepEqual(pi.markdownTransformerOptions, { messageTypes: ["user"] });
});

test("input without a skill reference opener does not query the command registry", async (t) => {
  if (initialRelease) return t.skip("initial release queries commands for every input");
  const fixture = await createProvider([{ name: "alpha" }]);
  assert.deepEqual(fixture.handlers.get("input")({ text: "ordinary :alpha prose", source: "interactive" }, fixture.ctx), { action: "continue" });
  assert.equal(fixture.commandQueries, 0);
});

test("strips the stale appendix from input whose references were all removed", async (t) => {
  if (initialRelease) return t.skip("initial release has no appendix frames");
  const root = mkdtempSync(join(tmpdir(), "skill-autocomplete-removed-"));
  try {
    const path = join(root, "SKILL.md");
    writeFileSync(path, "---\nname: alpha\ndescription: fine\n---\nAlpha body.\n");
    const fixture = await createProvider([{ name: "alpha", path }]);
    const submit = (text) => fixture.handlers.get("input")({ text, source: "rpc" }, { mode: "rpc", ui: {} });
    const expanded = submit("use [[skill:alpha]] now");
    assert.equal(expanded.action, "transform");
    const edited = expanded.text.replace("[[skill:alpha]]", "nothing");
    assert.deepEqual(submit(edited), { action: "transform", text: "use nothing now" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("rejects empty and damaged skill files without loading any referenced skill", async (t) => {
  if (initialRelease) return t.skip("initial release loads damaged skill files");
  const root = mkdtempSync(join(tmpdir(), "skill-autocomplete-damaged-"));
  try {
    const good = join(root, "good.md");
    writeFileSync(good, "---\nname: good\ndescription: fine\n---\nGood body.\n");
    const path = join(root, "bad.md");
    const fixture = await createProvider([{ name: "good", path: good }, { name: "bad", path }]);
    const errors = [];
    const ctx = { mode: "rpc", ui: { notify: (message) => errors.push(message), setEditorText() {} } };
    const submit = () => fixture.handlers.get("input")({ text: "[[skill:good]] [[skill:bad]]", source: "rpc" }, ctx);
    for (const [content, reason] of [
      ["", /Empty skill file/],
      [" \n\n", /Empty skill file/],
      ["---\nname: bad\n---\n  \n", /Empty skill file/],
      ["---\nname: bad\ndescription: x\nBody.\n", /Unterminated frontmatter/],
      ["\uFEFF---\r\nname: bad\r\n", /Unterminated frontmatter/],
      ["---\nname: bad\n----- not a closing line\nBody.\n", /Unterminated frontmatter/],
      ["---\nname: bad\n--- trailing\n---\nBody.\n", /Unterminated frontmatter/],
      ["---\nname: bad\n----\n---\nBody.\n", /Unterminated frontmatter/],
      ["---\nname: [unclosed\n---\nBody.\n", /./],
    ]) {
      writeFileSync(path, content);
      errors.length = 0;
      assert.deepEqual(submit(), { action: "handled" }, JSON.stringify(content));
      assert.equal(errors.length, 1);
      assert.match(errors[0], reason);
    }
    for (const [content, body] of [
      ["Body without frontmatter.\n", "Body without frontmatter."],
      ["----\nAfter a rule.\n", "----\nAfter a rule."],
      ["---foo\nkey: [unclosed\n---\nTail.\n", "---foo\nkey: [unclosed\n---\nTail."],
      ["\uFEFF---\r\nname: bad\r\n---\r\nBody.\r\n", "Body."],
    ]) {
      writeFileSync(path, content);
      const result = submit();
      assert.equal(result.action, "transform", JSON.stringify(content));
      assert.ok(result.text.includes(`--- Skill bad (references relative to ${root}) ---\n${body}\n`), JSON.stringify(content));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
