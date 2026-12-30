import { createHash } from "node:crypto";

export interface RegisteredSkill {
  name: string;
  description?: string;
  source: string;
  sourceInfo?: { path?: string };
}

export interface EligibleSkill {
  name: string;
  description?: string;
  sourceInfo: { path: string };
}

export interface ExpandedSkill {
  name: string;
  body: string;
  directory: string;
}

const DISPLAY_START = "<!-- pi-skill-autocomplete:v1 -->";
const DISPLAY_END = "<!-- /pi-skill-autocomplete:v1 -->";

/** Whether a skill name can be written as `[[skill:name]]`. */
export function isReferenceName(name: string): boolean {
  return /^[^\s[\]\\/]+$/.test(name);
}

/** Skills that can be both completed and resolved; names have the `skill:` prefix removed. */
export function registeredSkills(commands: RegisteredSkill[]): EligibleSkill[] {
  return commands.flatMap(({ name, description, source, sourceInfo }) => {
    const path = sourceInfo?.path;
    const skillName = name.slice("skill:".length);
    if (source !== "skill" || !name.startsWith("skill:") || !path || !isReferenceName(skillName)) return [];
    return [{ name: skillName, description, sourceInfo: { ...sourceInfo, path } }];
  });
}

// Pi's editor rewrites CR/CRLF and tabs when it restores queued messages. `bytes`
// and `sha256` always cover the exact payload; a payload the editor would rewrite
// also records `editor-bytes` and `editor-sha256` for that one rewritten form.
function editorNormalized(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ");
}

function frameDigest(encodedNames: string, payload: string): string {
  return createHash("sha256").update(`${encodedNames}\n${payload}`, "utf8").digest("hex");
}

const FRAME_HEADER = / names=([^\s]+) bytes=(0|[1-9][0-9]*) sha256=([a-f0-9]{64})(?: editor-bytes=([1-9][0-9]*) editor-sha256=([a-f0-9]{64}))?( open-fence)?\n/y;
// Where generated content can start. Pi's native `/skill:` block opens a message, and Pi joins
// the queued messages it restores to the editor with a blank line.
const REGION_START = /<!-- pi-skill-autocomplete:v1 -->|(?<=^|\n\n)<skill name="([^"\n]+)" location="/g;
// A block opening the message is Pi's own even if its skill has since moved or been removed.
const LEADING_BLOCK = /^<skill name="[^"\n]+" location="[^"\n]*">\nReferences are relative to [^\n]*\.\n\n/;
const FRAME_TERMINATOR = Buffer.from(`\n${DISPLAY_END}`);

/**
 * A generated appendix (has `names`) or a native skill block (has `skill`). An `openFence`
 * appendix followed an unclosed fence, so a fence closed around it later does not quote it.
 */
interface Region { start: number; end: number; names?: string[]; openFence?: boolean; skill?: string; quoted?: boolean }

function decodeNames(encoded: string): string[] | undefined {
  try {
    const names = encoded.split(",").map((part) => {
      const name = decodeURIComponent(part);
      return name && encodeURIComponent(name) === part ? name : "";
    });
    return names.every(Boolean) ? names : undefined;
  } catch {
    return undefined;
  }
}

/** Complete appendices and leading or registered native blocks, in order. Content nested in one is skipped. */
function findRegions(text: string, skillPaths: Map<string, string>): Region[] {
  const regions: Region[] = [];
  let bytes: Buffer | undefined;
  let measured = 0;
  let measuredBytes = 0;
  let blockClose = -1;
  let end = 0;
  for (const match of text.matchAll(REGION_START)) {
    const start = match.index;
    if (start < end) continue;
    const from = start + match[0].length;
    const skill = match[1];
    if (skill !== undefined) {
      const path = skillPaths.get(skill);
      const generated = start === 0
        ? LEADING_BLOCK.test(text)
        : path !== undefined && text.startsWith(`${path}">\nReferences are relative to `, from);
      if (!generated) continue;
      if (blockClose < from) {
        const found = text.indexOf("\n</skill>", from);
        blockClose = found < 0 ? Infinity : found;
      }
      if (blockClose === Infinity) continue;
      end = blockClose + "\n</skill>".length;
      regions.push({ start, end, skill });
      continue;
    }
    FRAME_HEADER.lastIndex = from;
    const header = FRAME_HEADER.exec(text);
    const names = header && decodeNames(header[1]);
    if (!header || !names) continue;
    const payloadStart = from + header[0].length;
    bytes ??= Buffer.from(text, "utf8");
    measuredBytes += Buffer.byteLength(text.slice(measured, payloadStart), "utf8");
    measured = payloadStart;
    for (const [size, digest] of [[header[2], header[3]], [header[4], header[5]]]) {
      // The declared length locates the end, so end markers quoted by the payload cost nothing.
      const close = measuredBytes + Number(size);
      if (!digest || !bytes.subarray(close, close + FRAME_TERMINATOR.length).equals(FRAME_TERMINATOR)) continue;
      const payload = bytes.toString("utf8", measuredBytes, close);
      // This detects accidental frame damage; it is not an authenticity signature.
      if (frameDigest(header[1], payload) !== digest) continue;
      // Anything may follow: image hints, or text typed after a restored message.
      end = payloadStart + payload.length + FRAME_TERMINATOR.length;
      regions.push({ start, end, names, openFence: header[6] !== undefined });
      break;
    }
  }
  return regions;
}

/**
 * Split a message into generated regions and the authored Markdown around them, flagging
 * regions that an authored code fence quotes. An unclosed fence quotes nothing.
 */
function readMessage(text: string, skillPaths: Map<string, string>): { regions: Region[]; authored: string } {
  const regions = findRegions(text, skillPaths);
  let authored = "";
  let copied = 0;
  const positions = regions.map(({ start, end }) => {
    authored += text.slice(copied, start);
    const position = authored.length;
    authored += "\n\n";
    copied = end;
    return position;
  });
  authored += text.slice(copied);
  if (regions.length > 0) {
    const { fences } = scanBlocks(authored, new Uint8Array(authored.length));
    let next = 0;
    regions.forEach((region, index) => {
      while (next < fences.length && fences[next][1] <= positions[index]) next++;
      region.quoted = !region.openFence && next < fences.length && fences[next][0] < positions[index];
    });
  }
  return { regions, authored };
}

/** Replace each unquoted appendix and its separating blank line, preserving all surrounding text. */
function replaceAppendices(text: string, regions: Region[], replacement: (names: string[]) => string): string {
  let result = "";
  let copied = 0;
  for (const { names, quoted, start, end } of regions) {
    if (!names || quoted) continue;
    const cut = text.slice(start - 2, start) === "\n\n" ? start - 2 : start;
    result += text.slice(copied, cut) + replacement(names);
    copied = end;
  }
  return result + text.slice(copied);
}

/** Replace only complete, integrity-checked generated appendices in display Markdown. */
export function compactSkillReferenceDisplay(markdown: string): string {
  return replaceAppendices(markdown, readMessage(markdown, new Map()).regions, (names) => {
    const summary = names.map((name) => {
      const longestBacktickRun = Math.max(0, ...Array.from(name.matchAll(/`+/g), ([run]) => run.length));
      const fence = "`".repeat(longestBacktickRun + 1);
      const content = name.startsWith("`") || name.endsWith("`") ? ` ${name} ` : name;
      return `${fence}${content}${fence}`;
    }).join(", ");
    return `\n\nSkills loaded: ${summary}`;
  });
}

function isEscaped(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

/**
 * Mark fenced code inactive and return the explicitly closed fences, plus the blocks that an
 * inline code span cannot leave.
 * A line-based approximation of CommonMark covering block quotes and list items.
 */
function scanBlocks(text: string, inactive: Uint8Array) {
  const blocks: Array<[number, number]> = [];
  const fences: Array<[number, number]> = [];
  let containers: number[] = []; // 0 is a block quote; otherwise a list item's content indent.
  let fence: { character: string; length: number; start: number } | undefined;
  let paragraph: [number, number] | undefined;
  const endParagraph = () => {
    if (paragraph) blocks.push(paragraph);
    paragraph = undefined;
  };
  let offset = 0;
  while (offset < text.length) {
    const newline = text.indexOf("\n", offset);
    const end = newline < 0 ? text.length : newline;
    const fullEnd = newline < 0 ? end : newline + 1;
    let line = text.slice(offset, end).replace(/\r$/, "");

    let depth = 0;
    for (const indent of containers) {
      if (indent === 0) {
        const quote = line.match(/^ {0,3}> ?/);
        if (!quote) break;
        line = line.slice(quote[0].length);
      } else if (line.trim() === "") line = "";
      else if (line.startsWith(" ".repeat(indent))) line = line.slice(indent);
      else break;
      depth++;
    }
    const left = depth < containers.length;

    if (fence && !left) {
      inactive.fill(1, offset, fullEnd);
      const closing = line.match(/^ {0,3}(`+|~+)[ \t]*$/);
      if (closing && closing[1][0] === fence.character && closing[1].length >= fence.length) {
        fences.push([fence.start, fullEnd]);
        fence = undefined;
      }
      offset = fullEnd;
      continue;
    }
    fence = undefined; // A fence ends with its block quote or list item.

    const opened: number[] = [];
    const thematicBreak = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
    while (!thematicBreak.test(line)) {
      const marker = line.match(/^ {0,3}(?:(>) ?|(?:[-+*]|[0-9]{1,9}[.)])(?: {1,4}(?! )| |$))/);
      if (!marker) break;
      opened.push(marker[1] ? 0 : Math.max(2, marker[0].length));
      line = line.slice(marker[0].length);
    }

    const opening = line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/);
    const opensFence = opening && !(opening[1][0] === "`" && opening[2].includes("`"));
    const blankLine = line.trim() === "";
    const singleLine = thematicBreak.test(line) || /^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:=+|-+)[ \t]*$)/.test(line);
    // Unprefixed text directly after a quoted or listed paragraph lazily continues it.
    const lazy = left && paragraph && !opened.length && !opensFence && !blankLine && !singleLine;
    if (!lazy) {
      if (left || opened.length) endParagraph();
      containers = [...containers.slice(0, depth), ...opened];
    }

    if (opensFence) {
      endParagraph();
      fence = { character: opening[1][0], length: opening[1].length, start: offset };
      inactive.fill(1, offset, fullEnd);
    } else if (blankLine) endParagraph();
    else if (singleLine) {
      endParagraph();
      blocks.push([offset, end]);
    } else paragraph = [paragraph?.[0] ?? offset, end];
    offset = fullEnd;
  }
  endParagraph();
  return { blocks, fences, openFence: fence !== undefined };
}

/** Cheap check for input that expansion could change, including a stale appendix. */
export function needsSkillExpansion(text: string): boolean {
  return text.includes("[[skill:") || text.includes(DISPLAY_START);
}

/** Find explicitly authored, active [[skill:name]] references in user text. */
export function scanSkillReferences(text: string): Array<{ name: string; start: number }> {
  if (!text.includes("[[skill:")) return [];
  const inactive = new Uint8Array(text.length);
  for (const [from, to] of scanBlocks(text, inactive).blocks) {
    const block = text.slice(from, to);
    for (let i = 0; i < block.length;) {
      if (block[i] !== "`" || isEscaped(block, i)) { i++; continue; }
      let end = i + 1;
      while (block[end] === "`") end++;
      const delimiter = block.slice(i, end);
      let close = -1;
      for (let next = block.indexOf("`", end); next >= 0;) {
        let nextEnd = next + 1;
        while (block[nextEnd] === "`") nextEnd++;
        if (nextEnd - next === delimiter.length) { close = nextEnd; break; }
        next = block.indexOf("`", nextEnd);
      }
      if (close < 0) { i = end; continue; }
      inactive.fill(1, from + i, from + close);
      i = close;
    }
  }

  const references: Array<{ name: string; start: number }> = [];
  for (const match of text.matchAll(/\[\[skill:/g)) {
    const start = match.index;
    if (inactive[start] || isEscaped(text, start)) continue;
    const close = text.indexOf("]]", start + match[0].length);
    const name = text.slice(start + match[0].length, close < 0 ? text.length : close);
    if (close < 0 || !isReferenceName(name)) throw new Error(`Invalid skill reference: ${text.slice(start, close < 0 ? text.length : close + 2)}`);
    references.push({ name, start });
  }
  return references;
}

/**
 * Resolve and append unique reference bodies; callers provide Pi's live registry.
 * Restored or edited messages have their old appendices replaced, so a result may
 * have no loaded skills when its references were removed.
 */
export function expandSkillReferences(
  input: string,
  commands: RegisteredSkill[],
  readSkill: (path: string) => { body: string; directory: string },
  maxBytes = 131072,
): { text: string; loaded: ExpandedSkill[] } | undefined {
  if (!needsSkillExpansion(input)) return undefined;
  const skills = new Map(registeredSkills(commands).map((skill) => [skill.name, skill]));
  const { regions, authored } = readMessage(input, new Map(Array.from(skills, ([name, skill]) => [name, skill.sourceInfo.path])));
  const text = replaceAppendices(input, regions, () => "");
  const refreshed = text !== input && text.trim() !== "" ? { text, loaded: [] } : undefined;
  const references = scanSkillReferences(authored);
  if (references.length === 0) return refreshed;
  const leadingCommand = text.match(/^\/([^\s/]+)/)?.[1];
  if (leadingCommand && commands.some((command) => command.source === "prompt" && command.name === leadingCommand)) {
    throw new Error("Skill references cannot be used in native prompt-template invocations");
  }
  // Pi ends a native skill name only at a literal space, not at other whitespace.
  const nativeName = text.startsWith("/skill:") ? text.slice("/skill:".length).split(" ", 1)[0] : undefined;
  const loaded: ExpandedSkill[] = [];
  // Skills already present as native blocks, including those in restored queued messages.
  const seen = new Set(regions.flatMap(({ skill, quoted }) => skill === undefined || quoted ? [] : [skill]));
  let bytes = 0;
  for (const { name } of references) {
    if (seen.has(name)) continue;
    seen.add(name);
    const command = skills.get(name);
    if (!command) throw new Error(`Unknown registered skill: ${name}`);
    const skill = readSkill(command.sourceInfo.path);
    // Pi loads the leading native skill itself; reading it first keeps an unreadable file from failing open.
    if (name === nativeName) continue;
    bytes += Buffer.byteLength(skill.body, "utf8");
    if (bytes > maxBytes) throw new Error(`Referenced skill bodies exceed ${maxBytes} UTF-8 bytes`);
    loaded.push({ name, ...skill });
  }
  if (loaded.length === 0) return refreshed;
  const additions = loaded.map(({ name, directory, body }) =>
    `\n\n--- Skill ${name} (references relative to ${directory}) ---\n${body}`,
  ).join("");
  const loadingNotice = "The following referenced skills are already loaded. Follow these instructions directly; do not read their SKILL.md files again unless explicitly asked to reload them. You may read supporting files referenced by these skills as needed.";
  const payload = `${loadingNotice}${additions}`;
  const names = loaded.map(({ name }) => encodeURIComponent(name)).join(",");
  const normalized = editorNormalized(payload);
  const editorFields = normalized === payload ? "" : ` editor-bytes=${Buffer.byteLength(normalized, "utf8")} editor-sha256=${frameDigest(names, normalized)}`;
  const openFence = /```|~~~/.test(authored) && scanBlocks(authored, new Uint8Array(authored.length)).openFence;
  const envelope = `${DISPLAY_START} names=${names} bytes=${Buffer.byteLength(payload, "utf8")} sha256=${frameDigest(names, payload)}${editorFields}${openFence ? " open-fence" : ""}\n${payload}\n${DISPLAY_END}`;
  return { text: `${text}\n\n${envelope}`, loaded };
}
