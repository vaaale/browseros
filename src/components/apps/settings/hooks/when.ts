// When something happened, the way Settings → Hooks says it (057 design §3.11):
// "today 14:02:11", "yesterday 09:05:00", else "2026-09-03 23:59:59" — local
// time, to the second, because a last error is matched against the log by it.

const two = (n: number) => String(n).padStart(2, "0");

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

export function formatWhen(at: number, now: number = Date.now()): string {
  const when = new Date(at);
  const time = `${two(when.getHours())}:${two(when.getMinutes())}:${two(when.getSeconds())}`;
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (dayKey(when) === dayKey(today)) return `today ${time}`;
  if (dayKey(when) === dayKey(yesterday)) return `yesterday ${time}`;
  return `${dayKey(when)} ${time}`;
}
