# Assessment

A record of what was checked and what remains limited. It is not a security certification.

## Current status

- **Supported Pi:** 1.12.0 minimum. **Tested Pi:** 1.12.0 only. Peer ranges stay `*` (Pi host convention), so the minimum is documented, not enforced. Node.js `>=22.19.0`.
- **Published:** npm `latest` was `0.1.6`, with an SLSA provenance attestation, when checked. The source manifest's `0.1.0` is intentional. Changes in this source tree are not in `0.1.6` until released.
- **Value over native Pi:** `/skill:name` expands one leading skill; otherwise the model decides whether to read a listed skill. The extension loads several referenced skills, anywhere in a prompt, deterministically. The cost is context and session size. It does not make the model obey them. For a single skill, native Pi is enough.

## Verification

Run locally on 2026-12-30 (darwin arm64, Node v26.15.1, Pi 1.12.0) against the uncommitted working tree based on `e06c9d7`:

| Command | Result |
| --- | --- |
| `npm run check` | passed, no lint warnings |
| `npm run test:feasibility` | passed (including the known `initialImages` limitation) |
| `npm run test:artifact` | passed |
| `npm run release:check` | passed |
| `npm run test:release` | passed |
| `npm audit`, root and `.github/release-tools` | 0 vulnerabilities |

Separately, the release controller reported on macOS with Node 22.24 and 24.24 and npm 12.2.3: `check`, `test:feasibility`, `bench`, `test:artifact` and both audits passed; and archives for all 7 published versions were prepared read-only through `runRelease`. Linux, actionlint, and a live release are not covered by either record.

## Baseline findings and disposition

The baseline at `ac3f6328fcedcdff18c36cac7eb8d0e8ca6be0da` contained five tracked files:

| Baseline file | Finding | Resolution or disposition |
| --- | --- | --- |
| `extensions/skill-autocomplete.ts` | Completion searched name/description with one substring tier; selected text was natural language and did not guarantee loading. Explicit-only skills were rewritten into a leading `/skill:` command, so multiple selections could not reliably load multiple bodies. | `:` completion now uses Pi's registered skill commands, including explicit-only skills, and inserts `[[skill:name]]`. Search ranks exact, prefix, substring, fuzzy-name, then description-only results, with alphabetical ties. Submission expansion is in `extensions/skill-reference-parser.ts` and the input handler; it preserves authored text and appends unique, full trimmed bodies. `/` and `@` completion delegates to Pi's wrapped provider. |
| `tests/skill-autocomplete.mjs` | The small mocked test suite did not prove parser, filesystem, submission, real-Pi mode/source boundaries, ranking, or package behavior. | Tests now cover provider ranking/ownership/delegation and reference parsing/loading/failure. `tests/row5-*`, runtime probes, isolated runners, feasibility, and artifact checks add disposable fake-provider and installed-Pi coverage. They do not use a live profile or paid model. |
| `package.json` | The package was private and used an unscoped name, without a lockfile, executable gates, or a defined artifact allowlist. | It is now public-scoped `@soulwaxx/pi-skill-autocomplete@0.1.0`, with wildcard (`*`) Pi host peer ranges, Node `>=22.19.0`, locked development dependencies (Pi `1.7.0` at first release, now `1.12.0`), scripts, and a five-file runtime package allowlist. `npm run test:artifact` checks the packed output. |
| `README.md` | The short baseline description and git-source installation command did not document the new reference syntax or guarantees. | This README documents npm installation, migration, supported behaviors, failure handling, limits, and commands. |
| `LICENSE` | The MIT license was present. | Retained unchanged. |

This table distinguishes findings in the baseline from behavior verified in the present implementation; it is not a claim that the initial tests were exhaustive.

## Behavior and failure boundaries

- Completion and resolution share one eligibility rule: Pi registry entries with source `skill`, a path, and a name without whitespace, brackets or slashes. Completion ranks exact, prefix, substring, fuzzy name, then description matches. No skill file is read while typing. An item applied late changes the current token only if it still matches.
- Loading applies `stripFrontmatter` and `trim`; unterminated or malformed frontmatter and empty bodies are rejected. The 128 KiB cap covers unique bodies appended by the extension. Rejection is atomic and returns `handled`, because Pi would continue past a thrown input-handler error.
- A leading native `/skill:name` is not duplicated. Prompt templates containing active references are rejected.
- **Recovery:** the TUI pastes rejected text back (large pastes become a paste marker); RPC gets `set_editor_text`. Startup `initialImages` cannot be restored.
- **History and editor:** same-session history holds typed text. Resumed history, `/tree` and restored queued messages hold the stored text with its appendix. Resubmission replaces or removes intact appendices, except those quoted in a closed fence. New frames cover the exact payload and, where different, the editor-rewritten form (CRLF, tabs), and record an originally unclosed fence.
- **Display:** compaction applies to user messages in the TUI only. Stored and provider text is complete.
- **Markdown subset:** backslash escapes, block-limited inline code spans, and fenced code including inside block quotes and list items. It is a line-based approximation, not CommonMark.

## Known limitations

- Damaged or hand-edited appendices are ordinary text; references inside them can activate.
- Appendices from `0.1.6` or earlier with tabs or CRLF are recognized raw, but not after Pi's editor rewrites them. They carry no unclosed-fence marker.
- Pi's native skill block is ambiguous when its body has a literal `</skill>` line; following references can activate. The first block is recognized even if the file moved; later joined blocks require the current path.
- A skill file starting with `---` is always parsed as YAML frontmatter.
- References in indented code blocks, HTML comments and raw HTML are active.
- The picker query must start with a letter or digit; descriptions are searched only for letter, digit and hyphen queries.
- No token reduction, display toggle, custom block renderer, or automatic loading of supporting files.
- Loading does not prove model obedience or context fit. Audits do not prove the absence of vulnerabilities.
- The GitHub ruleset has bypass actors, there is no tag ruleset, immutable releases are disabled, and the squash title setting is `COMMIT_OR_PR_TITLE` (see [release operations](releasing.md)). The npm trusted-publisher settings were not inspected directly.

## Performance measurement

`npm run bench` on the machine above; observational, with no pass/fail threshold. Values are p50 / p95 in milliseconds.

| Measurement | Cases |
| --- | --- |
| Completion while typing | 10 skills 0.0049 / 0.0078; 100: 0.0322 / 0.0466; 1,000: 0.283 / 0.346 |
| Complete and apply, 100 skills | 1 line 0.0240 / 0.0278; 100 lines 0.0235 / 0.0284; 10,000 lines 0.0283 / 0.0304 |
| Input hook, 4 KiB bodies | 1 skill 0.051 / 0.061; 10: 0.312 / 0.377; 25: 0.741 / 0.876 |
| Input hook, one 128 KiB body | 0.194 / 0.226 |
| Scanner, 16,000 backtick delimiters plus a reference | unclosed 0.518 / 0.524; closed 0.161 / 0.162 |

Typing made no wrapped-provider searches or `readFileSync` calls. The input hook read each referenced file once per submission.
