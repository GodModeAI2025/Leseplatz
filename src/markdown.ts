// Small, DOM-based Markdown handling for excerpts. Nothing here uses innerHTML.

const INLINE = /\*\*([^*]+)\*\*|\[([^\]]+)\]\((https:\/\/[^)\s]+)\)|`([^`]+)`/g;

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Plain text without Markdown marks, for prompts and short descriptions. */
export function stripMarkdown(text: string): string {
  return text
    .replace(/```[a-z#+]*/gi, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/gm, "")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\|/g, " · ")
    .replace(/\s+/g, " ")
    .trim();
}

export function firstSentence(text: string): { first: string; rest: string } {
  const plain = stripMarkdown(text);
  const match = plain.match(/^(.+?[.!?])(\s+|$)/);
  if (!match) return { first: plain, rest: "" };
  return { first: match[1], rest: plain.slice(match[0].length).trim() };
}

function appendInline(parent: HTMLElement, text: string): void {
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const at = match.index ?? 0;
    if (at > last) parent.append(text.slice(last, at));
    if (match[1] !== undefined) {
      const strong = document.createElement("strong");
      strong.textContent = match[1];
      parent.append(strong);
    } else if (match[2] !== undefined) {
      const link = document.createElement("a");
      link.href = match[3];
      link.target = "_blank";
      link.rel = "noreferrer";
      link.textContent = match[2];
      parent.append(link);
    } else {
      const code = document.createElement("code");
      code.textContent = match[4];
      parent.append(code);
    }
    last = at + match[0].length;
  }
  if (last < text.length) parent.append(text.slice(last));
}

/** Renders an excerpt into `box`. A first heading equal to `title` is dropped. */
export function renderExcerpt(box: HTMLElement, raw: string, title: string): void {
  // Cut an unfinished link or code mark at the end of a clipped excerpt.
  let text = raw.replace(/\[[^\]\n]*(?:\]\([^)\n]*)?$/, "");
  if ((text.match(/`/g) ?? []).length % 2 === 1) text = text.slice(0, text.lastIndexOf("`"));
  const lines = text.split(/\r?\n/);
  let first = true;
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length === 0) return;
    const p = document.createElement("p");
    appendInline(p, paragraph.join(" "));
    box.append(p);
    paragraph = [];
  };
  for (const original of lines) {
    const line = original.trim();
    if (!line) {
      flush();
      continue;
    }
    if (/^`{3}/.test(line)) continue;
    const heading = line.match(/^#{1,6}\s*(.*)$/);
    if (heading) {
      flush();
      const wasFirst = first;
      first = false;
      if (wasFirst && normalize(heading[1]) === normalize(title)) continue;
      if (!heading[1]) continue;
      const h = document.createElement("p");
      h.className = "excerpt-head";
      appendInline(h, heading[1]);
      box.append(h);
      continue;
    }
    first = false;
    if (/^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/.test(line) || /^-{3,}$/.test(line)) continue;
    if (line.startsWith("|")) {
      flush();
      const cells = line.split("|").map((cell) => cell.trim()).filter(Boolean);
      const row = document.createElement("p");
      row.className = "excerpt-row";
      appendInline(row, cells.join(" · "));
      box.append(row);
      continue;
    }
    const item = line.match(/^[-*]\s+(.*)$/);
    if (item) {
      flush();
      const li = document.createElement("p");
      li.className = "excerpt-row";
      appendInline(li, `• ${item[1]}`);
      box.append(li);
      continue;
    }
    paragraph.push(line);
  }
  flush();
}
