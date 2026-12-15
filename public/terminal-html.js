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
    let codeOpen = false;
    const codeLines = [];
    function flushCode() {
      if (!codeLines.length) return;
      blocks.push({ kind: "code", text: codeLines.join("\n") });
      codeLines.length = 0;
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
        inlines.push(...proseInlines(chars, found.covered));
        if (parts[p].row === cursorRow) cursorPart = scanned[scanned.length - 1];
      }
      const prose = trimInlines(inlines);
      const proseText = inlineText(prose).trim();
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
      if (!proseText && !buttons.length && !field) continue;
      if (field) {
        flushCode();
        blocks.push({
          kind: "input",
          label: fieldLabel(blocks),
          value: field.value,
          placeholder: field.placeholder,
          col: cursorCol + 1,
          row: cursorRow + 1,
          multiline: parts.length > 1 || field.value.length > 60,
        });
        if (buttons.length) blocks.push({ kind: "actions", items: buttons.map(publicButton) });
        continue;
      }
      if (!proseText && buttons.length) {
        flushCode();
        blocks.push({ kind: "actions", items: buttons.map(publicButton) });
        continue;
      }
      if (parts.length === 1 && isTitle(parts[0], prose, buttons)) {
        flushCode();
        blocks.push({ kind: "title", inlines: prose });
        continue;
      }
      flushCode();
      if (proseText) blocks.push({ kind: "paragraph", inlines: prose });
      if (buttons.length) blocks.push({ kind: "actions", items: buttons.map(publicButton) });
    }
    flushCode();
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
    return inlineText(block.inlines);
  }

  function collectLinks(blocks) {
    const links = [];
    const seen = new Set();
    for (let i = 0; i < blocks.length; i += 1) {
      const inlines = blocks[i].inlines || [];
      for (let j = 0; j < inlines.length; j += 1) {
        if (!inlines[j].href) continue;
        const key = `${inlines[j].href}\n${inlines[j].text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        links.push({ href: inlines[j].href, text: inlines[j].text });
      }
    }
    return links;
  }

  function renderInlines(inlines) {
    return (Array.isArray(inlines) ? inlines : []).map((inline) => {
      let html = escapeText(inline.text);
      const href = safeHref(inline.href);
      if (href) html = `<a href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer">${html}</a>`;
      if (inline.bold) html = `<strong>${html}</strong>`;
      if (inline.italic) html = `<em>${html}</em>`;
      return html;
    }).join("");
  }

  function renderPage(page) {
    const blocks = page && Array.isArray(page.blocks) ? page.blocks : [];
    if (!blocks.length) return '<article class="html-page"><p class="html-empty">Waiting for the session.</p></article>';
    const parts = ['<article class="html-page">'];
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (block.kind === "title") parts.push(`<h2>${renderInlines(block.inlines)}</h2>`);
      else if (block.kind === "paragraph") parts.push(`<p>${renderInlines(block.inlines)}</p>`);
      else if (block.kind === "code") parts.push(`<pre class="html-code">${escapeText(block.text)}</pre>`);
      else if (block.kind === "actions") {
        const items = Array.isArray(block.items) ? block.items : [];
        parts.push('<div class="html-actions">');
        for (let j = 0; j < items.length; j += 1) {
          const item = items[j];
          parts.push(`<button type="button" class="html-button" data-act="button" data-cmd="${escapeAttr(publicCmd(item.cmd))}" data-col="${item.col | 0}" data-row="${item.row | 0}">${escapeText(item.label)}</button>`);
        }
        parts.push("</div>");
      } else if (block.kind === "input") {
        const placeholder = block.placeholder ? ` placeholder="${escapeAttr(block.placeholder)}"` : "";
        const common = ` data-field="composer" data-act="field" data-value="${escapeAttr(block.value || "")}" data-col="${block.col | 0}" data-row="${block.row | 0}" autocomplete="off"${placeholder}`;
        parts.push('<form class="html-field">');
        parts.push(`<label><span class="html-field-name">${escapeText(block.label || "Message")}</span>`);
        if (block.multiline) parts.push(`<textarea${common} rows="4">${escapeText(block.value || "")}</textarea>`);
        else parts.push(`<input type="text"${common} value="${escapeAttr(block.value || "")}">`);
        parts.push("</label></form>");
      }
    }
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
  };
});
