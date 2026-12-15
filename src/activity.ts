const SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;
const FOOTER_BUSY = /esc to interrupt|ctrl\+c:cancel|send to bg|awaiting tool|running tool/i;
const STATUS_BUSY = /esc to interrupt|awaiting tool|running tool|\bgenerating\b/i;

/**
 * The agent is working only when the live composer says so.
 * Scrollback is ignored: a finished turn can mention "thinking", and the idle
 * footer "Ctrl+e:expand thinking" is a control for a completed block.
 */
export function paneLooksBusy(text: string): boolean {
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
  if (FOOTER_BUSY.test(footer)) return true;
  const status = (box >= 0 ? lines.slice(Math.max(0, box - 3), box) : lines.slice(-6)).join("\n");
  return SPINNER.test(status) || STATUS_BUSY.test(status);
}
