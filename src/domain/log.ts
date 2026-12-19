/**
 * Operational warnings for conditions that cannot change a request's outcome (for example storage
 * left behind after a write that already succeeded). One JSON line on the runtime console, which
 * Forge collects as app logs. Never pass business payloads or personal data.
 */
interface ConsoleLike {
  warn(message: string): void;
}

export function logWarning(event: string, details: Readonly<Record<string, unknown>>): void {
  const c = (globalThis as { console?: ConsoleLike }).console;
  c?.warn(JSON.stringify({ event, ...details }));
}
