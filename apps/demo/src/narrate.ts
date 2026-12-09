// Presenter-facing terminal output: act banners, what to say and point at, Enter prompts, checks.
import { createInterface, type Interface } from "node:readline";

const tty = process.stdout.isTTY;
const paint = (code: string) => (text: string) => (tty ? `\x1b[${code}m${text}\x1b[0m` : text);
export const bold = paint("1");
export const dim = paint("2");
const green = paint("32");
const red = paint("31");
const cyan = paint("36");

export class Narrator {
  private readline: Interface | null = null;
  private lines: Array<() => void> = [];
  failures: string[] = [];

  constructor(private readonly auto: boolean) {
    if (!auto) {
      this.readline = createInterface({ input: process.stdin });
      this.readline.on("line", () => { this.lines.shift()?.(); });
    }
  }

  act(number: number | string, title: string, claim: string): void {
    const rule = "─".repeat(72);
    console.log(`\n${cyan(rule)}\n${bold(`ACT ${number} · ${title}`)}  ${dim(claim)}\n${cyan(rule)}`);
  }

  /** What to tell the audience / where to point. */
  say(...bullets: string[]): void {
    for (const bullet of bullets) console.log(`  • ${bullet}`);
  }

  info(text: string): void { console.log(`  ${dim("›")} ${text}`); }
  link(label: string, url: string): void { console.log(`  ${dim("›")} ${label}: ${bold(url)}`); }

  pass(text: string): void { console.log(`  ${green("✓")} ${text}`); }
  fail(text: string, hint?: string): void {
    this.failures.push(text);
    console.log(`  ${red("✗")} ${text}${hint ? `\n    ${dim(hint)}` : ""}`);
  }
  check(ok: boolean, text: string, hint?: string): boolean {
    if (ok) this.pass(text); else this.fail(text, hint);
    return ok;
  }

  /** Waits for Enter (skipped in --auto). */
  async enter(action: string): Promise<void> {
    if (this.auto) return;
    process.stdout.write(`\n  ${bold("⏎")} Press Enter to ${action} `);
    await new Promise<void>((done) => this.lines.push(done));
  }

  /**
   * Resolves when `condition` holds, or when the presenter presses Enter (then `onEnter` runs) —
   * the escape hatch if something in the browser goes wrong. In --auto, `onEnter` runs at once.
   */
  async untilOrEnter(prompt: string, condition: () => Promise<boolean>, onEnter: () => Promise<void>): Promise<"condition" | "enter"> {
    if (this.auto) { await onEnter(); return "enter"; }
    process.stdout.write(`\n  ${bold("⏳")} ${prompt} ${dim("(or press Enter to do it from here)")} `);
    let pressed = false;
    const waiter = () => { pressed = true; };
    this.lines.push(waiter);
    while (!pressed) {
      if (await condition().catch(() => false)) {
        this.lines = this.lines.filter((item) => item !== waiter);
        process.stdout.write("\n");
        return "condition";
      }
      await new Promise((done) => setTimeout(done, 700));
    }
    await onEnter();
    return "enter";
  }

  close(): void { this.readline?.close(); }
}

/** Polls `probe` until it returns a value (not undefined) or the timeout passes. */
export async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs: number, intervalMs = 400): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    await new Promise((done) => setTimeout(done, intervalMs));
  }
  return undefined;
}
