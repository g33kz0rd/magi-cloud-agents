/* Fixed-size terminal screen as HTML. The PTY stays 120x32; the page only scales this grid. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.TerminalHtml = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const STATIC_COLS = 120;
  const STATIC_ROWS = 32;
  const FG = "#e4e4e7";
  const BG = "#0c0c0e";
  const ANSI16 = Object.freeze([
    "#2e3436", "#cc0000", "#4e9a06", "#c4a000", "#3465a4", "#75507b", "#06989a", "#d3d7cf",
    "#555753", "#ef2929", "#8ae234", "#fce94f", "#729fcf", "#ad7fa8", "#34e2e2", "#eeeeec",
  ]);
  const CUBE = Object.freeze([0, 95, 135, 175, 215, 255]);
  const COLOR = /^(?:#[0-9a-fA-F]{6}|rgb\(\d{1,3},\d{1,3},\d{1,3}\))$/;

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

  function renderScreen(rows) {
    const parts = [];
    const list = Array.isArray(rows) ? rows : [];
    for (let r = 0; r < list.length; r += 1) {
      parts.push('<div class="html-row">');
      const runs = Array.isArray(list[r]) ? list[r] : [];
      if (!runs.length) parts.push('<span class="html-cell" style="grid-column:span 1"> </span>');
      for (let i = 0; i < runs.length; i += 1) {
        const run = runs[i] || {};
        const span = Math.max(1, Math.min(500, run.span | 0));
        const classes = ["html-cell"];
        if (run.bold) classes.push("is-bold");
        if (run.italic) classes.push("is-italic");
        if (run.underline) classes.push("is-underline");
        if (run.dim) classes.push("is-dim");
        if (run.caret) classes.push("is-caret");
        const style = [`grid-column:span ${span}`];
        if (typeof run.fg === "string" && COLOR.test(run.fg)) style.push(`color:${run.fg}`);
        if (typeof run.bg === "string" && COLOR.test(run.bg)) style.push(`background-color:${run.bg}`);
        parts.push(`<span class="${classes.join(" ")}" style="${style.join(";")}">${escapeText(run.text)}</span>`);
      }
      parts.push("</div>");
    }
    return parts.join("");
  }

  return { STATIC_COLS, STATIC_ROWS, FG, BG, cssColor, renderScreen, escapeText };
});
