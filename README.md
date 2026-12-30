# pi-skill-autocomplete

Mid-prompt skill completion and explicit skill loading for Pi. The extension uses Pi's registered skill list, adds a `:` picker, and inserts `[[skill:name]]` references. At submission, the complete bodies of referenced registered skills are appended to the user message. This is experimental software in the `0.x` series: inspect the source and test it in your own setup before relying on it.

## Why use it instead of `/skill:`

Pi's native `/skill:name` expands one skill, and only at the start of a prompt; the rest of the line is its argument. Pi also lets the model read a listed skill on demand. Use either of those when they are enough. This extension is for loading several skills, anywhere in a prompt, without relying on the model to read them, including skills hidden with `disable-model-invocation`. The cost is that every referenced body is added to the message and stored in the session.

## Install

```text
pi install npm:@soulwaxx/pi-skill-autocomplete
```

Reload Pi after installation.

- **Pi:** 1.12.0 is the minimum supported version and the only version tested. Older versions are unsupported. The wildcard peer dependencies follow Pi's host-package convention, so npm does not enforce this minimum.
- **Node.js:** `>=22.19.0`. CI is configured for Linux and macOS with Node 22 and 24.
- **Versions:** npm releases are versioned from Git tags; `0.1.0` in this repository's `package.json` is an intentional placeholder. This source tree can be ahead of the latest npm release, so behavior described here may not be published yet.

## Use

In a prompt, type `:` at a token boundary, then search by skill name or description. For example, in the middle of a draft:

```text
Review this change using :code-review and summarize risks.
```

Choose a result with Tab to insert a visible reference:

```text
Review this change using [[skill:code-review]] and summarize risks.
```

You can also type or paste `[[skill:name]]` directly. A valid reference explicitly requests that registered skill even if Pi hides it from model invocation. Repeated references load a skill once, in the order of first appearance.

Names containing whitespace, `[`, `]`, `/` or `\` cannot be referenced. A picker query starts with a letter or digit and may contain punctuation allowed in names; descriptions are searched only for queries of letters, digits and hyphens. Text that matches no skill is left to normal completion.

### Submission

The extension reads skill files only when TUI or RPC user input is submitted, never while typing. It removes frontmatter, trims each body, and appends a notice telling the model not to read those `SKILL.md` files again, followed by the bodies in first-reference order, once per skill. The notice is guidance, not enforcement. Supporting files are not loaded, skill bodies are not expanded recursively, and nothing is added to the system prompt.

A file that starts with a `---` line is always read as YAML frontmatter, so a body that opens with a Markdown horizontal rule is stripped or rejected. Start such a body with other text.

A native `/skill:name` at the start can be combined with references. A skill that Pi loads that way is not appended a second time, including in restored queued messages. Pi's native block has no unambiguous end: if a skill body contains a literal `</skill>` line, later text from that body is treated as yours, and references in it can load. The first block of a message is recognized even if the skill file has moved; blocks joined later must match the skill's current path.

The submission is rejected as a whole, and nothing is sent, if any active reference is invalid or unknown, or its file is unreadable, empty, or has malformed or unterminated frontmatter; if the appended bodies exceed 128 KiB (131,072 UTF-8 bytes); or if the prompt invokes a native prompt template.

- **TUI:** the rejected text is pasted back into the editor. Pi may show a large draft as a paste marker.
- **Images:** images passed when Pi started cannot be restored this way. Relaunch Pi with the attachment to retry.
- **RPC:** clients must handle the `notify` and `set_editor_text` extension UI requests to show the error and recover the draft.

Print and JSON modes and extension-generated messages are not expanded. Commands that Pi consumes before extension input hooks are unaffected. Normal `/` and `@` completion is preserved.

### Display, history and editing

The appendix is stored in the session and sent to the model in full, so compaction of the display saves no tokens. The TUI shows user messages with a `Skills loaded: ...` line in place of the appendix; RPC and HTML output show the stored text. The appendix carries a length and SHA-256 frame to detect accidental damage; it is not authentication.

- Up arrow in the session where you typed a prompt recalls what you typed.
- History after a restart or resume, `/tree`, and restored queued messages put the stored text, appendix included, in the editor. You can edit around it and resubmit: intact appendices are replaced by fresh loads from the current files and references. Removing every reference removes the appendix.
- An appendix quoted inside a closed code fence is kept as quoted text. An appendix generated after a prompt with an unclosed fence is marked, so it is still replaced if you close the fence later.
- Do not edit inside an appendix. A damaged one is treated as ordinary text.

### What counts as a reference

A reference is ignored when escaped with an odd number of backslashes, inside an inline code span, or inside a fenced code block (three or more backticks or tildes), including fences in block quotes and list items. An unclosed fence stays literal to the end of its container, and code spans do not cross blank lines or block boundaries.

This is a line-based approximation of Markdown, not a CommonMark parser. References in indented code blocks, HTML comments and raw HTML are **active**.

## Migration

Previously, choosing a completion inserted natural-language text such as `use the \`name\` skill` (or moved an explicit-only skill into a leading `/skill:` command). That text did not guarantee that the selected skill body reached the model, and multiple leading native skill commands did not provide a reliable multi-skill loading mechanism. Completions now insert `[[skill:name]]`. Existing natural-language text does not trigger loading; replace it with an explicit reference or select a completion. Pi's native direct `/skill:name` command remains Pi-native.

Appendices stored by `0.1.6` or earlier are recognized while their stored text is unchanged. If their bodies contain tabs or CRLF line endings and Pi's editor has rewritten them (resumed history, `/tree`, restored queue), they are no longer recognized: delete them before resubmitting. They also lack the unclosed-fence marker.

## Development and checks

Use Node.js `>=22.19.0`:

```sh
npm ci --ignore-scripts
npm run check
npm run test:feasibility
npm run test:artifact
npm run bench
npm ci --prefix .github/release-tools --ignore-scripts
npm run release:check
npm run test:release
npm audit --audit-level=high
npm audit --prefix .github/release-tools --audit-level=high
```

For GitHub Actions workflow syntax validation, install the actionlint version selected in `.github/workflows/test.yml` and verify its archive SHA-256 against the matching upstream release's checksum manifest, then run:

```sh
actionlint .github/workflows/*.yml
```

`npm run check` runs the test suite, TypeScript check, and Biome lint. Tests run in disposable homes, Pi profiles, and working directories with a small environment-variable allowlist; they use fake providers and make no paid model calls. `npm run test:artifact` packs and unpacks the runtime allowlist, then checks the package using the packed extension. `npm run bench` reports local completion and submission timings. Release verification and recovery tests use fakes; no command above publishes a package or creates a release.

CI tests Linux/macOS on Node 22 and 24. PR metadata edits run only the title check. Renovate maintains dependencies and pinned CI tools through reviewed PRs. Releases reuse verified PR evidence, test the actual versioned package, and publish through npm OIDC with provenance; there is no npm-token fallback.

See [the assessment](docs/assessment.md) for baseline findings, benchmark details, and limitations, and [release operations](docs/releasing.md) for the maintainer-only release and recovery procedures. These documents are in the source repository; the packed npm artifact includes the README, not the `docs/` directory.
