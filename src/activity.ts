const SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;
const FOOTER_BUSY = /esc to interrupt|ctrl\+c:cancel|send to bg|awaiting tool|running tool/i;
const STATUS_BUSY = /esc to interrupt|awaiting tool|running tool|\bgenerating\b/i;
const FOOTER_DRAFT = /enter:send/i;
const FOOTER_DONE = /ctrl\+e:expand thinking|enter:expand/i;

/**
 * The live composer, not the scrollback. A finished answer can mention
 * "thinking", and "Ctrl+e:expand thinking" only expands that finished block.
 */
function composer(text: string): { footer: string; status: string; box: boolean } {
  const lines = text.replace(/\r/g, "").split("\n");
  let footer = "";
  let box = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (!footer && line.trim()) footer = line;
    if (line.includes("╭")) {
      box = i;
      break;
    }
  }
  // The status line can sit well above the box, with a run of blank rows between them.
  const above: string[] = [];
  if (box >= 0) {
    for (let i = box - 1; i >= 0 && above.length < 4; i--) {
      const line = lines[i] ?? "";
      if (line.trim()) above.push(line);
    }
  }
  const status = (box >= 0 ? above : lines.slice(-6)).join("\n");
  return { footer, status, box: box >= 0 };
}

function composerBusy(footer: string, status: string): boolean {
  return FOOTER_BUSY.test(footer) || SPINNER.test(status) || STATUS_BUSY.test(status);
}

/** Spinner, cancel footer, or a running-tool status above the composer. */
export function paneLooksBusy(text: string): boolean {
  const { footer, status } = composer(text);
  return composerBusy(footer, status);
}

/**
 * The turn is over. "Worked for" stays above the box, and Enter:send appears
 * while the next message is typed. Keystrokes live inside the box, so they
 * are not a new turn.
 */
export function paneAtPrompt(text: string): boolean {
  const { footer, status, box } = composer(text);
  if (!box || composerBusy(footer, status)) return false;
  return /worked for/i.test(status) || FOOTER_DRAFT.test(footer) || FOOTER_DONE.test(footer);
}
