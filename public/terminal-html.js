/* Cursor session as a page. The PTY stays 200x64; this script turns that screen into fields, buttons, and links. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.TerminalHtml = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const STATIC_COLS = 200;
  const STATIC_ROWS = 64;
  const FG = "#e4e4e7";
  const BG = "#0c0c0e";
  const ANSI16 = Object.freeze([
    "#2e3436", "#cc0000", "#4e9a06", "#c4a000", "#3465a4", "#75507b", "#06989a", "#d3d7cf",
    "#555753", "#ef2929", "#8ae234", "#fce94f", "#729fcf", "#ad7fa8", "#34e2e2", "#eeeeec",
  ]);
  const CUBE = Object.freeze([0, 95, 135, 175, 215, 255]);
  const BOX = /[\u2500-\u257F\u2580-\u259F]/;
  const PROMPT = /^[ \t]*[>❯›»➔→][ \t]?/;

  function paletteColor(index) {
    const i = index & 255;
    if (i < 16) return ANSI16[i];
    if (i >= 232) {
      const level = 8 + (i - 232) * 10;
      return `rgb(${level},${level},${level})`;
    }
    const n = i - 16;
    return `rgb(${CUBE[Math.floor(n / 36)]},${CUBE[Math.floor(n / 6) % 6]},${CUBE[n % 6]})`;
  }

  function cssColor(kind, value) {
    const n = Number(value) >>> 0;
    if (kind === "rgb") return `rgb(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255})`;
    if (kind === "palette") return paletteColor(n);
    return "";
  }

  function escapeText(text) {
    return String(text ?? "").replace(/[&<>]/g, (ch) => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : "&gt;"));
  }

  function escapeAttr(text) {
    return escapeText(text).replace(/"/g, "&quot;");
  }

  function safeHref(value) {
    const href = String(value || "").trim();
    if (!/^https?:\/\//i.test(href)) return "";
    if (/[\s<>"']/.test(href)) return "";
    return href;
  }

  function publicCmd(cmd) {
    if (cmd === "enter" || cmd === "esc" || cmd === "click") return cmd;
    if (/^key:[a-zA-Z0-9]$/.test(cmd)) return cmd;
    if (/^ctrl:[a-z]$/.test(cmd)) return cmd;
    return "click";
  }

  function keysForLabel(label) {
    const raw = String(label || "").replace(/\s+/g, " ").trim();
    const lower = raw.toLowerCase();
    if (!raw) return "click";
    if (/^(send|submit|enter|ok|done|continue|confirm|run|accept)$/.test(lower)) return "enter";
    if (/^(yes|y)$/.test(lower)) return "key:y";
    if (/^(no|n)$/.test(lower)) return "key:n";
    if (/^(cancel|esc|escape|back|close|abort)$/.test(lower)) return "esc";
    const ctrl = /^ctrl\+([a-z])$/.exec(lower);
    if (ctrl) return `ctrl:${ctrl[1]}`;
    if (raw.length === 1 && /[a-z0-9]/i.test(raw)) return `key:${raw}`;
    return "click";
  }

  function commandBytes(cmd) {
    const clean = publicCmd(cmd);
    if (clean === "enter") return "\r";
    if (clean === "esc") return "\x1b";
    if (/^key:[a-zA-Z0-9]$/.test(clean)) return clean.slice(4);
    if (/^ctrl:[a-z]$/.test(clean)) return String.fromCharCode(clean.charCodeAt(5) - 96);
    return "";
  }

  function fieldKeys(previous, next, submit) {
    const before = String(previous ?? "").slice(0, 8000);
    const after = String(next ?? "").slice(0, 8000);
    let out = "";
    if (before !== after) {
      if (before.length) {
        out += "\x1b[C".repeat(before.length);
        out += "\x7f".repeat(before.length);
      }
      out += after;
    }
    if (submit) out += "\r";
    return out;
  }

  function splitUrls(text, href) {
    if (href) return [{ text, href }];
    const out = [];
    const re = /https?:\/\/[^\s<>"']+/gi;
    let last = 0;
    let match = re.exec(text);
    while (match) {
      let url = match[0];
      let extra = "";
      while (url.length && /[.,);:!?\]]$/.test(url)) {
        extra = url.slice(-1) + extra;
        url = url.slice(0, -1);
      }
      const safe = safeHref(url);
      if (match.index > last) out.push({ text: text.slice(last, match.index) });
      out.push(safe ? { text: url, href: safe } : { text: url });
      if (extra) out.push({ text: extra });
      last = match.index + match[0].length;
      match = re.exec(text);
    }
    if (last < text.length) out.push({ text: text.slice(last) });
    if (!out.length) out.push({ text });
    return out;
  }

  function normalizeLine(line, row) {
    const runs = Array.isArray(line && line.runs) ? line.runs : [];
    const pieces = [];
    let col = 0;
    for (let i = 0; i < runs.length; i += 1) {
      const run = runs[i] || {};
      const text = String(run.text || "");
      if (!text) continue;
      const start = Number.isInteger(run.col) ? run.col : col;
      pieces.push({
        text,
        col: start,
        bold: Boolean(run.bold),
        italic: Boolean(run.italic),
        inverse: Boolean(run.inverse),
        dim: Boolean(run.dim),
        href: safeHref(run.href),
      });
      col = start + text.length;
    }
    return { row, wrapped: Boolean(line && line.wrapped), pieces };
  }

  function scanChars(part) {
    const chars = [];
    for (let p = 0; p < part.pieces.length; p += 1) {
      const piece = part.pieces[p];
      for (let i = 0; i < piece.text.length; i += 1) {
        chars.push({
          ch: piece.text[i],
          col: piece.col + i,
          bold: piece.bold,
          italic: piece.italic,
          dim: piece.dim,
          href: piece.href,
          inverse: piece.inverse,
        });
      }
    }
    return chars;
  }

  function findButtons(chars, row) {
    const buttons = [];
    const covered = new Set();
    let i = 0;
    while (i < chars.length) {
      if (!chars[i].inverse) {
        i += 1;
        continue;
      }
      let j = i;
      while (j < chars.length && chars[j].inverse) j += 1;
      const slice = chars.slice(i, j);
      const label = slice.map((cell) => cell.ch).join("").replace(/[\u2500-\u257F\u2580-\u259F]/g, " ").replace(/\s+/g, " ").trim().replace(/^\[(.+)\]$/, "$1").trim();
      if (label && label.length <= 80) {
        buttons.push({
          label,
          cmd: publicCmd(keysForLabel(label)),
          col: slice[0].col + 1,
          row: row + 1,
          fromCol: slice[0].col,
          toCol: slice[slice.length - 1].col + 1,
        });
        for (let k = i; k < j; k += 1) covered.add(k);
      }
      i = j;
    }
    const plain = chars.map((cell) => (BOX.test(cell.ch) ? " " : cell.ch)).join("");
    const re = /(^|\s)\[([^\[\]\n]{1,32})\](?=$|\s)/g;
    let match = re.exec(plain);
    while (match) {
      const inner = match[2].trim();
      const start = match.index + match[1].length;
      const end = start + match[0].length - match[1].length;
      let overlap = false;
      for (let k = start; k < end; k += 1) if (covered.has(k)) overlap = true;
      if (inner && !/:\/\//.test(inner) && !overlap && chars[start]) {
        buttons.push({
          label: inner,
          cmd: publicCmd(keysForLabel(inner)),
          col: chars[start].col + 1,
          row: row + 1,
          fromCol: chars[start].col,
          toCol: chars[end - 1].col + 1,
        });
        for (let k = start; k < end; k += 1) covered.add(k);
      }
      match = re.exec(plain);
    }
    return { buttons, covered };
  }

  function proseInlines(chars, covered) {
    const inlines = [];
    let current = null;
    function push(inline) {
      if (!inline || !inline.text) return;
      const parts = splitUrls(inline.text, inline.href);
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        if (!part.text) continue;
        const inlineOut = { text: part.text, bold: inline.bold, italic: inline.italic };
        if (part.href) inlineOut.href = part.href;
        inlines.push(inlineOut);
      }
    }
    for (let i = 0; i < chars.length; i += 1) {
      if (covered.has(i)) {
        push(current);
        current = null;
        continue;
      }
      const cell = chars[i];
      const ch = BOX.test(cell.ch) ? " " : cell.ch;
      const href = cell.href || "";
      if (current && current.bold === cell.bold && current.italic === cell.italic && (current.href || "") === href) current.text += ch;
      else {
        push(current);
        current = { text: ch, bold: cell.bold, italic: cell.italic, href };
      }
    }
    push(current);
    return inlines;
  }

  function trimInlines(inlines) {
    const copy = inlines.map((inline) => ({ ...inline }));
    while (copy.length && !copy[0].text.trim()) copy.shift();
    while (copy.length && !copy[copy.length - 1].text.trim()) copy.pop();
    if (copy.length) {
      copy[0].text = copy[0].text.replace(/^\s+/, "");
      copy[copy.length - 1].text = copy[copy.length - 1].text.replace(/\s+$/, "");
    }
    return copy.filter((inline) => inline.text);
  }

  function inlineText(inlines) {
    return inlines.map((inline) => inline.text).join("");
  }

  function fieldFromChars(chars, covered) {
    let raw = "";
    let meaningful = false;
    let typed = false;
    for (let i = 0; i < chars.length; i += 1) {
      if (covered.has(i) || BOX.test(chars[i].ch)) continue;
      raw += chars[i].ch;
      if (chars[i].ch.trim()) {
        meaningful = true;
        if (!chars[i].dim) typed = true;
      }
    }
    const stripped = raw.replace(PROMPT, "").trim();
    if (meaningful && !typed) return { raw, value: "", placeholder: stripped };
    return { raw, value: stripped, placeholder: "" };
  }

  function wantsInput(field, row, rowCount, buttonCount) {
    if (PROMPT.test(field.raw) || field.placeholder) return true;
    if (buttonCount && field.value.length <= 80) return true;
    const nearEnd = row >= Math.max(0, rowCount - 12);
    const blank = !field.value && !field.placeholder;
    if (nearEnd && (blank || field.value.length <= 48)) return true;
    if (field.value.length > 0 && field.value.length <= 24) return true;
    return false;
  }

  function isTitle(part, inlines, buttons) {
    if (buttons.length) return false;
    const text = inlineText(inlines).trim();
    if (!text || text.length > 80) return false;
    if (inlines.some((inline) => inline.href)) return false;
    let saw = false;
    for (let i = 0; i < part.pieces.length; i += 1) {
      const visible = part.pieces[i].text.replace(/[\u2500-\u257F\u2580-\u259F]/g, "").trim();
      if (!visible) continue;
      saw = true;
      if (!part.pieces[i].bold || part.pieces[i].inverse || part.pieces[i].dim) return false;
    }
    return saw;
  }

  function takeChars(inlines, count) {
    const out = [];
    let left = count;
    for (let i = 0; i < inlines.length && left > 0; i += 1) {
      const inline = inlines[i];
      if (inline.text.length <= left) {
        out.push(inline);
        left -= inline.text.length;
      } else {
        out.push({ ...inline, text: inline.text.slice(0, left) });
        left = 0;
      }
    }
    return trimInlines(out);
  }

  function skipChars(inlines, count) {
    const out = [];
    let skip = count;
    for (let i = 0; i < inlines.length; i += 1) {
      const inline = inlines[i];
      if (skip >= inline.text.length) {
        skip -= inline.text.length;
        continue;
      }
      out.push(skip > 0 ? { ...inline, text: inline.text.slice(skip) } : inline);
      skip = 0;
    }
    return trimInlines(out);
  }

  function lastGap(text) {
    const re = /\s{3,}/g;
    let at = -1;
    let match = re.exec(text);
    while (match) {
      at = match.index;
      match = re.exec(text);
    }
    return at;
  }

  function cutInlines(inlines, count) {
    const out = [];
    let left = count;
    for (let i = 0; i < inlines.length && left > 0; i += 1) {
      const inline = inlines[i];
      if (inline.text.length <= left) {
        out.push(inline);
        left -= inline.text.length;
      } else {
        out.push({ ...inline, text: inline.text.slice(0, left) });
        left = 0;
      }
    }
    return out;
  }

  function columnSplit(inlines) {
    const text = inlineText(inlines);
    const cut = lastGap(text);
    if (cut < 1) return { inlines, side: "" };
    return { inlines: takeChars(inlines, cut), side: text.slice(cut).trim() };
  }

  function sideIsMeta(side) {
    if (!side) return false;
    if (isChrome(side) || /^\d{1,2}:\d{2}\s*(?:AM|PM)?$/.test(side)) return true;
    if (/^[▼▸]/.test(side) && /(?:Stashed|Shift\+Tab|cursor-cli|shortcut)/.test(side)) return true;
    return false;
  }

  function stripLineMeta(inlines) {
    const text = inlineText(inlines);
    const trimmed = text.trim();
    if (!trimmed || /^\d{1,2}:\d{2}\s*(?:AM|PM)?$/.test(trimmed) || isChrome(trimmed)) return { inlines: [], cut: true };
    const clock = text.match(/^(.*\S)\s{2,}(\d{1,2}:\d{2}\s*(?:AM|PM)?)\s*$/);
    if (clock) return { inlines: cutInlines(inlines, clock[1].length), cut: true };
    const gap = lastGap(text);
    if (gap > 0 && sideIsMeta(text.slice(gap).trim())) return { inlines: cutInlines(inlines, gap), cut: true };
    const footer = text.search(/\s{2,}▼|\s+Shift\+Tab:|\s+\[sess_[0-9a-f]/i);
    if (footer > 0) return { inlines: cutInlines(inlines, footer), cut: true };
    return { inlines, cut: false };
  }

  function isChrome(text) {
    const line = String(text || "").replace(/\s+/g, " ").trim();
    if (!line) return false;
    if (/Shift\+Tab/.test(line) && /Ctrl\+/.test(line)) return true;
    if (/always-approve/.test(line) && /shortcut/i.test(line)) return true;
    if (/\bsess_[0-9a-f]{4,}\b/i.test(line) && /cursor-cli/.test(line)) return true;
    if (/^sess_[0-9a-f]/i.test(line)) return true;
    if (/\bStashed\b/.test(line) && /(?:Grok|Shift\+|shortcut|cursor-cli|always-approve)/.test(line)) return true;
    return false;
  }

  const ACTIVITY_PREFIX = /^[◆◈◇▸▼✦✧]\s*/;

  function activityBody(text) {
    return String(text || "").replace(ACTIVITY_PREFIX, "").trim();
  }

  function isNote(text) {
    const line = String(text || "").trim();
    if (isDroppedActivity(line)) return false;
    if (/^[◆◈◇▸▼✦✧]\s*(?:Thought for|Edited|Searched|Read|Ran|Created|Wrote|Updated|Exploring)\b/.test(line)) return true;
    if (/^(?:Thought for \d|Edited \d|Searched \d|Read \d|Read \S*[/.]\S*|Ran \d)/.test(line)) return true;
    return false;
  }

  function isModelStatus(text) {
    const line = String(text || "").replace(/\s+/g, " ").trim();
    if (!line || line.length > 80) return false;
    return /^Grok\s+\d+(?:\.\d+)*\s*(?:\([^)]*\))?(?:\s*[·•]\s*\S.*)?$/.test(line);
  }

  function isDroppedActivity(text) {
    const line = activityBody(text).replace(/\s+/g, " ").trim();
    if (!line || line.length > 120) return false;
    return /^(?:Worked for|Explored)\b/i.test(line);
  }

  function isSessionHeader(text) {
    const line = String(text || "").replace(/\s+/g, " ").trim();
    if (!line || line.length > 160) return false;
    return /^(?:[\w./-]+)\s+\/(?:[^/\s]+\/){2,}[^/\s]+(?:\s+\d+(?:\.\d+)?k\s*\/\s*\d+(?:\.\d+)?k)?$/i.test(line);
  }

  function isLiveStatus(text) {
    const line = String(text || "").replace(/\s+/g, " ").trim();
    if (!line || line.length > 140) return false;
    if (/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*/.test(line)) return true;
    if (/^(?:Starting session|Waiting for response|Compacting)\b/i.test(line)) return true;
    if (/^Context \d+% full/i.test(line)) return true;
    if (/^[▾]\s*Queued\b/i.test(line)) return true;
    return false;
  }

  function isSubhead(text) {
    const line = String(text || "").replace(/\s+/g, " ").trim();
    if (line.length < 3 || line.length > 64) return false;
    if (!/:$/.test(line)) return false;
    if (/[.!?]/.test(line.slice(0, -1))) return false;
    if (/https?:/i.test(line)) return false;
    return true;
  }

  function asListItem(inlines) {
    const text = inlineText(inlines);
    const bullet = text.match(/^\s*[•\-]\s+/);
    if (bullet && text.slice(bullet[0].length).trim()) {
      return { ordered: false, inlines: skipChars(inlines, bullet[0].length) };
    }
    const numbered = text.match(/^\s*\d+[.)]\s+/);
    if (numbered && text.slice(numbered[0].length).trim()) {
      return { ordered: true, inlines: skipChars(inlines, numbered[0].length) };
    }
    return null;
  }

  function isChannelLabel(label) {
    return /^(?:unified(?:-alpha)?|stable|alpha|enterprise|legacy)$/i.test(String(label || "").trim());
  }

  function queueAct(label) {
    const name = String(label || "").replace(/\s+/g, " ").trim().toLowerCase();
    if (/^(?:send now|steer)$/.test(name) || name === "\u2934") return "steer";
    if (name === "edit" || name === "\u270e" || name === "\u270f") return "edit";
    if (/^(?:remove|x)$/.test(name) || name === "\u2715" || name === "\u2717" || name === "\u00d7") return "remove";
    return "";
  }

  function isQueueHeader(text) {
    const line = String(text || "").replace(/\s+/g, " ").trim();
    if (!line || line.length > 80) return false;
    if (/^(?:[^\w\s]{0,4}\s*)?\d+\s+queued(?:\s*,\s*enter to send now)?$/i.test(line)) return true;
    if (/^queued(?:\s*[·•]\s*enter to send now)?$/i.test(line)) return true;
    if (/^\d+\s+more prompts?\s+waiting\b/i.test(line)) return true;
    return false;
  }

  function isFrameLine(chars) {
    let marks = 0;
    let other = 0;
    const cells = Array.isArray(chars) ? chars : [];
    for (let i = 0; i < cells.length; i += 1) {
      if (!String(cells[i].ch || "").trim()) continue;
      if (BOX.test(cells[i].ch)) marks += 1;
      else other += 1;
    }
    return marks > 0 && other === 0;
  }

  function queueActionList(rowButtons, row) {
    const found = { steer: null, edit: null, remove: null };
    const list = Array.isArray(rowButtons) ? rowButtons : [];
    for (let i = 0; i < list.length; i += 1) {
      const act = queueAct(list[i].label);
      if (!act || found[act]) continue;
      found[act] = { act, cmd: list[i].cmd, col: list[i].col, row: list[i].row, cell: true };
    }
    const line = row > 0 ? row : 1;
    const fallback = {
      steer: { act: "steer", cmd: "enter", col: 1, row: line, cell: false },
      edit: { act: "edit", cmd: "key:e", col: 1, row: line, cell: false },
      remove: { act: "remove", cmd: "key:x", col: 1, row: line, cell: false },
    };
    return ["steer", "edit", "remove"].map((act) => found[act] || fallback[act]);
  }

  function queueLabel(act) {
    if (act === "steer") return "Steer";
    if (act === "edit") return "Edit";
    return "Remove";
  }

  function queueSvg(act) {
    if (act === "steer") return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 12.5 L12.5 3.5 M7.5 3.5 H12.5 V8.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    if (act === "edit") return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.2 2.8 L13.2 6.8 L5.2 14.8 H1.2 V10.8 Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';
    return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4 L12 12 M12 4 L4 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
  }

  function isThinking(text) {
    const line = String(text || "").replace(/\s+/g, " ").trim();
    if (!line || line.length > 96) return false;
    return /^(?:[^\w\s]{1,3}\s*)?Thinking(?:\.{2,}|\u2026)(?=\s|$)/i.test(line);
  }

  function fileNameOf(raw) {
    const token = String(raw || "").trim();
    if (/^https?:\/\//i.test(token)) {
      const path = token.replace(/^https?:\/\/[^/?#]+/i, "").split("?")[0].split("#")[0];
      let segment = path.split("/").filter(Boolean).pop() || "";
      try { segment = decodeURIComponent(segment); } catch { /* keep the raw segment */ }
      if (segment) return segment;
      return token.replace(/^https?:\/\//i, "").split(/[/?#]/)[0];
    }
    if (token.startsWith("/") && !/\s/.test(token)) return token.split("/").filter(Boolean).pop() || "";
    return "";
  }

  function promptTokens(text) {
    const value = String(text || "");
    const out = [];
    const re = /https?:\/\/[^\s]+|\/[^\s]+/g;
    let last = 0;
    let match = re.exec(value);
    while (match) {
      let token = match[0];
      let extra = "";
      while (token.length && /[.,);:!?]$/.test(token)) {
        extra = token.slice(-1) + extra;
        token = token.slice(0, -1);
      }
      const name = fileNameOf(token);
      if (match.index > last) out.push({ kind: "text", text: value.slice(last, match.index) });
      if (name) out.push({ kind: "file", href: token, name });
      else out.push({ kind: "text", text: token });
      if (extra) out.push({ kind: "text", text: extra });
      last = match.index + match[0].length;
      match = re.exec(value);
    }
    if (last < value.length) out.push({ kind: "text", text: value.slice(last) });
    return out;
  }

  function asUser(inlines) {
    const text = inlineText(inlines);
    const match = text.match(/^\s*[>❯]\s+/);
    if (!match || !text.slice(match[0].length).trim()) return null;
    return skipChars(inlines, match[0].length);
  }

  function noteText(value) {
    return String(value || "").replace(ACTIVITY_PREFIX, "").replace(/\s+[>›»]\s*$/, "").trim();
  }

  function leadNote(inlines) {
    const text = inlineText(inlines);
    const match = text.match(/^(\s*(?:[◆◈◇▸▼✦✧]\s*)?Thought for .{1,40})\s+(?=[A-Z])([\s\S]+)$/);
    if (!match || !isNote(match[1].trim())) return null;
    const rest = skipChars(inlines, match[1].length);
    if (inlineText(rest).trim().length < 8) return null;
    const label = noteText(match[1]);
    if (!label) return null;
    return { note: [{ text: label }], rest };
  }

  function fieldLabel(blocks) {
    const prev = blocks[blocks.length - 1];
    if (!prev || (prev.kind !== "paragraph" && prev.kind !== "title")) return "Message";
    const text = inlineText(prev.inlines).trim();
    if (!text.endsWith(":") || text.length > 40) return "Message";
    return text.slice(0, -1).trim() || "Message";
  }

  function pageFromLines(lines, options) {
    const list = Array.isArray(lines) ? lines : [];
    const cursorRow = options && Number.isInteger(options.cursorRow) ? options.cursorRow : -1;
    const cursorCol = options && Number.isInteger(options.cursorCol) ? options.cursorCol : 0;
    const rowCount = options && options.rows > 0 ? options.rows : Math.max(list.length, STATIC_ROWS);
    const cols = options && options.cols > 0 ? options.cols : STATIC_COLS;
    const physical = list.map((line, row) => normalizeLine(line, row));
    const logical = [];
    for (let i = 0; i < physical.length; i += 1) {
      if (physical[i].wrapped && logical.length) logical[logical.length - 1].parts.push(physical[i]);
      else logical.push({ parts: [physical[i]] });
    }
    const blocks = [];
    let separated = true;
    let queueFollows = false;
    let codeOpen = false;
    const codeLines = [];
    function flushCode() {
      if (!codeLines.length) return;
      blocks.push({ kind: "code", text: codeLines.join("\n") });
      codeLines.length = 0;
      separated = true;
    }
    function pushJoined(kind, body) {
      const next = trimInlines(body);
      if (!inlineText(next).trim()) return;
      const prev = blocks[blocks.length - 1];
      if (!separated && prev && prev.kind === kind && Array.isArray(prev.inlines)) {
        const tail = prev.inlines[prev.inlines.length - 1];
        if (tail && !/\s$/.test(tail.text)) prev.inlines.push({ text: " " });
        prev.inlines.push(...next);
      } else blocks.push({ kind, inlines: next });
      separated = false;
    }
    function pushList(item) {
      const next = trimInlines(item.inlines);
      if (!inlineText(next).trim()) return;
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === "list" && Boolean(prev.ordered) === Boolean(item.ordered)) prev.items.push(next);
      else blocks.push({ kind: "list", ordered: Boolean(item.ordered), items: [next] });
      separated = true;
    }
    function pushQueue(body, rowButtons, row) {
      const next = trimInlines(body);
      const text = inlineText(next).trim();
      const prev = blocks[blocks.length - 1];
      if (!text) {
        if (prev && prev.kind === "queue") {
          const extra = queueActionList(rowButtons, row);
          for (let n = 0; n < extra.length; n += 1) if (extra[n].cell) prev.actions[n] = extra[n];
        }
        return;
      }
      blocks.push({ kind: "queue", inlines: next, actions: queueActionList(rowButtons, row) });
      separated = true;
    }
    for (let i = 0; i < logical.length; i += 1) {
      const parts = logical[i].parts;
      const buttons = [];
      const inlines = [];
      let cursorPart = null;
      const scanned = [];
      for (let p = 0; p < parts.length; p += 1) {
        const chars = scanChars(parts[p]);
        const found = findButtons(chars, parts[p].row);
        scanned.push({ chars, covered: found.covered, buttons: found.buttons });
        buttons.push(...found.buttons);
        const piece = stripLineMeta(proseInlines(chars, found.covered));
        inlines.push(...piece.inlines);
        if (piece.cut && piece.inlines.length && p < parts.length - 1) inlines.push({ text: " " });
        if (parts[p].row === cursorRow) cursorPart = scanned[scanned.length - 1];
      }
      for (let b = buttons.length - 1; b >= 0; b -= 1) {
        if (isModelStatus(buttons[b].label)) buttons.splice(b, 1);
      }
      const prose = trimInlines(inlines);
      const proseText = inlineText(prose).trim();
      const frame = scanned.some((item) => isFrameLine(item.chars));
      const queueHeader = isQueueHeader(proseText);
      const onlyQueueButtons = buttons.length > 0 && buttons.every((button) => queueAct(button.label));
      const markedQueue = onlyQueueButtons && buttons.some((button) => {
        const act = queueAct(button.label);
        return act === "steer" || act === "edit";
      });
      const queueRowNumber = parts.length ? parts[0].row + 1 : 1;
      const fence = proseText === "```";
      if (codeOpen) {
        if (fence) {
          codeOpen = false;
          flushCode();
        } else codeLines.push(inlineText(inlines).replace(/\s+$/, ""));
        continue;
      }
      if (fence) {
        codeOpen = true;
        continue;
      }
      const onButton = Boolean(cursorPart && cursorPart.buttons.some((button) => cursorCol >= button.fromCol && cursorCol < button.toCol));
      let field = null;
      if (cursorPart && !onButton) {
        const partsField = scanned.map((item) => fieldFromChars(item.chars, item.covered));
        const raw = partsField.map((item) => item.raw).join("");
        const dimOnly = partsField.every((item) => !item.value) && partsField.some((item) => item.placeholder);
        field = {
          raw,
          value: dimOnly ? "" : raw.replace(PROMPT, "").trim(),
          placeholder: dimOnly ? partsField.map((item) => item.placeholder).filter(Boolean).join(" ").trim() : "",
        };
        const boxOnly = cursorPart.chars.some((cell) => BOX.test(cell.ch))
          && cursorPart.chars.every((cell) => BOX.test(cell.ch) || !String(cell.ch).trim())
          && !field.value
          && !field.placeholder;
        if (boxOnly || !wantsInput(field, cursorRow, rowCount, buttons.length)) field = null;
      }
      const composerLine = Boolean(field && PROMPT.test(field.raw) && !markedQueue && !queueHeader);
      if (frame || composerLine) queueFollows = false;
      if (field && !composerLine && (queueHeader || markedQueue || queueFollows)) field = null;
      if (isDroppedActivity(proseText) || isModelStatus(proseText) || isSessionHeader(proseText)) {
        queueFollows = false;
        separated = true;
        const channel = buttons.filter((button) => isChannelLabel(button.label));
        if (channel.length) blocks.push({ kind: "actions", items: channel.map(publicButton) });
        continue;
      }
      if (!proseText && !buttons.length && !field) {
        if (frame) queueFollows = false;
        separated = true;
        continue;
      }
      if (queueHeader && (onlyQueueButtons || !buttons.length)) {
        queueFollows = true;
        separated = true;
        continue;
      }
      if (field) {
        queueFollows = false;
        flushCode();
        separated = true;
        if (buttons.length) blocks.push({ kind: "actions", items: buttons.map(publicButton) });
        continue;
      }
      if (buttons.length && !onlyQueueButtons) queueFollows = false;
      if (markedQueue || (queueFollows && proseText && !isChrome(proseText) && !isThinking(proseText) && !isNote(proseText))) {
        flushCode();
        const shown = asUser(prose);
        pushQueue(shown && shown.length ? shown : prose, buttons, queueRowNumber);
        queueFollows = true;
        continue;
      }
      if (!proseText && onlyQueueButtons && blocks.length && blocks[blocks.length - 1].kind === "queue") {
        pushQueue([], buttons, queueRowNumber);
        separated = true;
        continue;
      }
      if (!proseText && buttons.length) {
        queueFollows = false;
        flushCode();
        separated = true;
        blocks.push({ kind: "actions", items: buttons.map(publicButton) });
        continue;
      }
      queueFollows = false;
      flushCode();
      const split = columnSplit(prose);
      const body = !split.side || sideIsMeta(split.side) ? split.inlines : prose;
      const bodyText = inlineText(body).trim();
      if (isChrome(bodyText) || isChrome(proseText)) {
        separated = true;
        if (buttons.length) blocks.push({ kind: "actions", items: buttons.map(publicButton) });
        continue;
      }
      const user = asUser(body);
      if (user && user.length) pushJoined("user", user);
      else {
        const lead = leadNote(body);
        if (lead) {
          blocks.push({ kind: "note", inlines: lead.note });
          separated = true;
          if (inlineText(lead.rest).trim()) pushJoined("paragraph", lead.rest);
        } else if (isNote(bodyText)) {
          const label = noteText(bodyText);
          blocks.push({ kind: "note", inlines: [{ text: label || bodyText }] });
          separated = false;
        } else if (!separated && blocks.length && blocks[blocks.length - 1].kind === "user" && !(parts.length === 1 && isTitle(parts[0], body, buttons))) {
          pushJoined("user", body);
        } else if (bodyText && (isThinking(bodyText) || isLiveStatus(bodyText))) {
          blocks.push({ kind: "note", aside: true, inlines: trimInlines(body) });
          separated = true;
        } else if (asListItem(body)) {
          pushList(asListItem(body));
        } else if (parts.length === 1 && isTitle(parts[0], body, buttons)) {
          blocks.push({ kind: "title", inlines: trimInlines(body) });
          separated = true;
        } else if (bodyText && isSubhead(bodyText)) {
          blocks.push({ kind: "subhead", inlines: trimInlines(body) });
          separated = true;
        } else if (bodyText) pushJoined("paragraph", body);
      }
      if (buttons.length) {
        blocks.push({ kind: "actions", items: buttons.map(publicButton) });
        separated = true;
      }
    }
    flushCode();
    const queued = [];
    for (let q = 0; q < blocks.length; q += 1) if (blocks[q].kind === "queue") queued.push(blocks[q]);
    for (let q = 0; q < queued.length; q += 1) {
      queued[q].index = q;
      queued[q].count = queued.length;
    }
    const text = blocks.map(blockPlain).join("\n").trim();
    return { cols, rows: rowCount, text, blocks, links: collectLinks(blocks) };
  }

  function publicButton(button) {
    return { label: button.label, cmd: button.cmd, col: button.col, row: button.row };
  }

  function blockPlain(block) {
    if (block.kind === "code") return block.text;
    if (block.kind === "actions") return block.items.map((item) => item.label).join(" ");
    if (block.kind === "input") return block.value || block.placeholder;
    if (block.kind === "list") return (block.items || []).map((item) => inlineText(item)).join("\n");
    return inlineText(block.inlines);
  }

  function collectLinks(blocks) {
    const links = [];
    const seen = new Set();
    for (let i = 0; i < blocks.length; i += 1) {
      const groups = blocks[i].kind === "list" ? (blocks[i].items || []) : [blocks[i].inlines || []];
      for (let g = 0; g < groups.length; g += 1) {
        const inlines = groups[g] || [];
        for (let j = 0; j < inlines.length; j += 1) {
          if (!inlines[j].href) continue;
          const key = `${inlines[j].href}\n${inlines[j].text}`;
          if (seen.has(key)) continue;
          seen.add(key);
          links.push({ href: inlines[j].href, text: inlines[j].text });
        }
      }
    }
    return links;
  }

  function formatPlain(text) {
    const src = String(text ?? "");
    const re = /`([^`\n]+)`|(^|[\s([{"'])((?:~\/|\/)[^\s<>"']+|(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,7})/g;
    let out = "";
    let last = 0;
    let match = re.exec(src);
    while (match) {
      out += escapeText(src.slice(last, match.index));
      if (match[2]) out += escapeText(match[2]);
      let code = match[1] || match[3] || "";
      let extra = "";
      while (code.length && /[.,);:!?]$/.test(code)) {
        extra = code.slice(-1) + extra;
        code = code.slice(0, -1);
      }
      if (code) out += `<code class="html-inline">${escapeText(code)}</code>`;
      if (extra) out += escapeText(extra);
      last = match.index + match[0].length;
      match = re.exec(src);
    }
    if (last < src.length) out += escapeText(src.slice(last));
    return out;
  }

  function renderInlines(inlines) {
    return (Array.isArray(inlines) ? inlines : []).map((inline) => {
      const href = safeHref(inline.href);
      let html = href ? escapeText(inline.text) : formatPlain(inline.text);
      if (href) html = `<a href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer">${html}</a>`;
      if (inline.bold) html = `<strong>${html}</strong>`;
      if (inline.italic) html = `<em>${html}</em>`;
      return html;
    }).join("");
  }

  function renderNote(block) {
    let html = renderInlines(block.inlines);
    if (!block.aside) {
      html = html.replace(/(\+\d+)/g, '<span class="html-add">$1</span>');
      html = html.replace(/(^|[\s>])(-\d+)(?![\w])/g, '$1<span class="html-del">$2</span>');
    }
    return `<p class="html-note${block.aside ? " html-aside" : ""}">${html}</p>`;
  }

  function renderParagraph(block) {
    const text = inlineText(block.inlines).trim();
    const bullets = text.match(/•\s+\S/g) || [];
    if (bullets.length >= 2 && /^\s*•/.test(text)) {
      const items = text.split(/\s*•\s+/).map((part) => part.trim()).filter(Boolean);
      if (items.length >= 2) return `<ul class="html-list">${items.map((item) => `<li>${formatPlain(item)}</li>`).join("")}</ul>`;
    }
    if (isSubhead(text)) return `<h3 class="html-subhead">${renderInlines(block.inlines)}</h3>`;
    return `<p>${renderInlines(block.inlines)}</p>`;
  }

  function renderBlock(block) {
    if (block.kind === "title") return `<h2>${renderInlines(block.inlines)}</h2>`;
    if (block.kind === "subhead") return `<h3 class="html-subhead">${renderInlines(block.inlines)}</h3>`;
    if (block.kind === "user") return `<p class="html-user">${renderInlines(block.inlines)}</p>`;
    if (block.kind === "note") return renderNote(block);
    if (block.kind === "paragraph") return renderParagraph(block);
    if (block.kind === "list") {
      const tag = block.ordered ? "ol" : "ul";
      const items = Array.isArray(block.items) ? block.items : [];
      return `<${tag} class="html-list">${items.map((item) => `<li>${renderInlines(item)}</li>`).join("")}</${tag}>`;
    }
    if (block.kind === "code") return `<pre class="html-code">${escapeText(block.text)}</pre>`;
    if (block.kind === "queue") {
      const actions = Array.isArray(block.actions) ? block.actions : [];
      const buttons = actions.map((item) => {
        const remove = item.act === "remove" ? " html-queue-remove" : "";
        return `<button type="button" class="html-queue-icon${remove}" data-act="button" data-queue="${escapeAttr(item.act)}" data-queue-index="${block.index | 0}" data-queue-count="${block.count | 0}" data-queue-cell="${item.cell ? "1" : "0"}" data-cmd="${escapeAttr(publicCmd(item.cmd))}" data-col="${item.col | 0}" data-row="${item.row | 0}" aria-label="${escapeAttr(queueLabel(item.act))}" title="${escapeAttr(queueLabel(item.act))}">${queueSvg(item.act)}</button>`;
      });
      return `<div class="html-queue"><p class="html-queue-text">${renderInlines(block.inlines)}</p><div class="html-queue-actions">${buttons.join("")}</div></div>`;
    }
    if (block.kind === "actions") {
      const items = Array.isArray(block.items) ? block.items : [];
      const buttons = items.map((item) => {
        const channel = isChannelLabel(item.label) ? " html-channel" : "";
        return `<button type="button" class="html-button${channel}" data-act="button" data-cmd="${escapeAttr(publicCmd(item.cmd))}" data-col="${item.col | 0}" data-row="${item.row | 0}">${escapeText(item.label)}</button>`;
      });
      return `<div class="html-actions">${buttons.join("")}</div>`;
    }
    return "";
  }

  function renderPage(page) {
    const blocks = page && Array.isArray(page.blocks) ? page.blocks : [];
    if (!blocks.length) return '<article class="html-page"><p class="html-empty">Waiting for the session.</p></article>';
    const parts = ['<article class="html-page">'];
    let open = false;
    function closeSection() {
      if (!open) return;
      parts.push("</section>");
      open = false;
    }
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      const html = renderBlock(block);
      if (!html) continue;
      if (block.kind === "user" && open) closeSection();
      if (!open) {
        parts.push('<section class="html-section">');
        open = true;
      }
      parts.push(html);
    }
    closeSection();
    parts.push("</article>");
    return parts.join("");
  }

  return {
    STATIC_COLS,
    STATIC_ROWS,
    FG,
    BG,
    cssColor,
    escapeText,
    safeHref,
    commandBytes,
    fieldKeys,
    pageFromLines,
    renderPage,
    promptTokens,
  };
});
