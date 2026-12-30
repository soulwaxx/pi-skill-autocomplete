/**
 * Mid-prompt skill autocomplete
 *
 * Lets you reference a skill from anywhere inside a prompt. Type `:` at a token
 * boundary to open a picker of every loaded skill. Selecting a completion
 * inserts an explicit reference:
 *
 *   review this PR, :cod   ->   review this PR, [[skill:code-review]]
 *
 * Authored references are expanded from Pi's registered skill files at
 * submission time, including skills hidden from model invocation.
 *
 * Harmony contract:
 * - Stacks ONE autocomplete provider on top of pi's built-in one via
 *   ctx.ui.addAutocompleteProvider. Every non-`:` case delegates to the wrapped
 *   provider unchanged, so `@` file and `/` command completion are untouched.
 * - Expands explicit references only for interactive TUI and RPC user input.
 *   Skill files are read synchronously at submission, never while typing. No
 *   skill content is elevated to the system prompt.
 */

import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { stripFrontmatter } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { compactSkillReferenceDisplay, expandSkillReferences, isReferenceName, needsSkillExpansion, registeredSkills } from "./skill-reference-parser.ts";
import { fuzzyMatch } from "@earendil-works/pi-tui";
import type {
	AutocompleteItem,
	AutocompleteProvider,
	AutocompleteSuggestions,
} from "@earendil-works/pi-tui";

const TRIGGER = ":";
const MAX_DESC = 60;
// A typed query starts with a letter or digit, which leaves `::`, `:)`, `:-)` and `:/` alone.
const QUERY_START = /^[\p{L}\p{N}]/u;
// Queries with other punctuation (`code_review`, `wiki.vault`, `ns:tool`) match names only.
const PLAIN_QUERY = /^[\p{L}\p{N}-]*$/u;
// A colon only starts a skill token at a real boundary — never inside
// `http://`, `12:30`, `key:value`, etc. — so normal typing is not hijacked.
const BOUNDARY_BEFORE = /[\s(\[{,]/;

interface Detected {
	/** Column of the triggering colon on the current line. */
	colonCol: number;
	/** Text typed after the colon (may be empty right after the colon). */
	query: string;
}

/** Detect a `:query` skill token ending at the cursor, or null. */
function detectToken(line: string, col: number): Detected | null {
	// The trigger is the last colon at a boundary, so later colons stay part of the name.
	let i = col - 1;
	while (i >= 0 && !(line[i] === TRIGGER && (i === 0 || BOUNDARY_BEFORE.test(line[i - 1])))) i--;
	if (i < 0) return null;
	const query = line.slice(i + 1, col);
	if (query !== "" && !(QUERY_START.test(query) && isReferenceName(query))) return null;
	return { colonCol: i, query };
}

function truncate(text: string): string {
	const oneLine = text.replace(/\s+/g, " ").trim();
	return oneLine.length > MAX_DESC ? `${oneLine.slice(0, MAX_DESC - 1)}…` : oneLine;
}

type Skill = ReturnType<typeof registeredSkills>[number];

/** Rank of a skill for a query (lower is better), or undefined when it does not match. */
function matchTier(skill: Skill, query: string): number | undefined {
	const q = query.toLowerCase();
	if (q === "") return 0;
	const name = skill.name.toLowerCase();
	if (name === q) return 0;
	if (name.startsWith(q)) return 1;
	if (name.includes(q)) return 2;
	if (fuzzyMatch(q, name).matches) return 3;
	if (PLAIN_QUERY.test(q) && skill.description?.toLowerCase().includes(q)) return 4;
	return undefined;
}

/** Read a referenced skill file, rejecting files that would load nothing or leak frontmatter. */
function readSkill(path: string): { body: string; directory: string } {
	const source = readFileSync(path, "utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	let body = source;
	// Only an exact `---` line opens frontmatter; a body starting `----` or `---foo` is plain text.
	if (/^---[ \t]*(?:\n|$)/.test(source)) {
		// Pi closes the block at the first `\n---`, whatever follows on that line, and returns an
		// unterminated block as body text. Require that first match to be an exact closing line.
		const closing = source.match(/\n---(.*)/);
		if (!closing || !/^[ \t]*$/.test(closing[1])) throw new Error(`Unterminated frontmatter in skill file: ${path}`);
		body = stripFrontmatter(source); // Throws on malformed YAML.
	}
	body = body.trim();
	if (!body) throw new Error(`Empty skill file: ${path}`);
	return { body, directory: dirname(path) };
}

function makeProvider(
	pi: ExtensionAPI,
	current: AutocompleteProvider,
): AutocompleteProvider {
	// Ownership is by item identity only: Pi may apply an item from an older, even cancelled,
	// request to the token as it is now, so the token is revalidated on apply.
	const owned = new WeakMap<AutocompleteItem, Skill>();

	const matchSkills = (query: string): AutocompleteItem[] => {
		const ranked = registeredSkills(pi.getCommands()).flatMap((skill) => {
			const tier = matchTier(skill, query);
			return tier === undefined ? [] : [{ skill, tier }];
		});
		ranked.sort((a, b) => a.tier - b.tier || (a.skill.name < b.skill.name ? -1 : a.skill.name > b.skill.name ? 1 : 0));
		return ranked.map(({ skill }) => {
			const item: AutocompleteItem = {
				value: skill.name,
				label: skill.name,
				description: skill.description ? truncate(skill.description) : undefined,
			};
			owned.set(item, skill);
			return item;
		});
	};

	return {
		triggerCharacters: [...(current.triggerCharacters ?? []), TRIGGER],

		async getSuggestions(
			lines,
			cursorLine,
			cursorCol,
			options,
		): Promise<AutocompleteSuggestions | null> {
			const line = lines[cursorLine] ?? "";
			const token = detectToken(line, cursorCol);
			if (token && !options.signal.aborted) {
				const items = matchSkills(token.query);
				// Only claim the dropdown when we actually match something (or the bare
				// colon was typed / Tab forced a plain query); otherwise stay out of the way.
				if (items.length > 0 || (PLAIN_QUERY.test(token.query) && (token.query === "" || options.force))) {
					return { items, prefix: token.query };
				}
			}
			return current.getSuggestions(lines, cursorLine, cursorCol, options);
		},

		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			const skill = owned.get(item);
			if (!skill) return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			const line = lines[cursorLine] ?? "";
			const token = detectToken(line, cursorCol);
			// A stale item of ours is never delegated: the wrapped provider would splice in the bare name.
			if (!token || token.query !== prefix || matchTier(skill, token.query) === undefined) {
				return { lines, cursorLine, cursorCol };
			}
			const next = [...lines];
			const insertion = `[[skill:${item.value}]]`;
			next[cursorLine] = line.slice(0, token.colonCol) + insertion + line.slice(cursorCol);
			return { lines: next, cursorLine, cursorCol: token.colonCol + insertion.length };
		},

		shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
			return (
				current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ??
				true
			);
		},
	};
}

export default function skillAutocompleteExtension(pi: ExtensionAPI): void {
	pi.registerMarkdownTransformer((markdown) => compactSkillReferenceDisplay(markdown), { messageTypes: ["user"] });
	pi.on("input", (event, ctx) => {
		// needsSkillExpansion keeps ordinary input from querying the command registry. It also admits
		// input whose references were all removed, so that its stale appendix is stripped.
		if ((ctx.mode !== "tui" && ctx.mode !== "rpc") || event.source === "extension" || !needsSkillExpansion(event.text)) {
			return { action: "continue" };
		}
		try {
			const expanded = expandSkillReferences(event.text, pi.getCommands(), readSkill);
			return expanded ? { action: "transform", text: expanded.text } : { action: "continue" };
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			const imageWarning = ctx.mode === "tui" && (event.images?.length ?? 0) > 0
				? " Retry requires relaunching Pi with the original image attachment."
				: "";
			try { ctx.ui.notify(`${reason}.${imageWarning}`, "error"); } catch { /* Keep the input blocked if notification fails. */ }
			try {
				if (ctx.mode === "tui") ctx.ui.pasteToEditor(event.text);
				else ctx.ui.setEditorText(event.text);
			} catch { /* Recovery failure must not submit the rejected input. */ }
			return { action: "handled" };
		}
	});
	let installed = false;

	pi.on("session_start", async (_event, ctx) => {
		if (installed || ctx.mode !== "tui") return;
		ctx.ui.addAutocompleteProvider((current) => makeProvider(pi, current));
		installed = true;
	});

	// A fresh runtime is rebuilt on reload/switch, so allow re-install afterwards.
	pi.on("session_shutdown", async () => {
		installed = false;
	});
}
