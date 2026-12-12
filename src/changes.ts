// Ordered line edits relative to the last snapshot. A matching line is an
// anchor only if it occurs once, so repeated rows never point at the wrong ref.
export function snapshotChanges(before: string, after: string): string {
  if (before === after) return "(unchanged)";
  const old = before.split("\n");
  const lines = after.split("\n");
  const positions = new Map<string, number>();
  old.forEach((line, i) => positions.set(line, positions.has(line) ? -1 : i));
  const edits: string[] = [];
  let start = 0, next = 0;
  for (let i = 0; i <= lines.length; i++) {
    const end = i === lines.length ? old.length
      : lines[i] === old[start] ? start : positions.get(lines[i]) ?? -1;
    if (end < start) continue;
    if (start < end || next < i) {
      edits.push(`@@ line ${start + 1}, remove ${end - start}, insert ${i - next} @@`, ...lines.slice(next, i));
    }
    start = end + 1;
    next = i + 1;
  }
  const patch = "Changes (original line numbers)\n" + edits.join("\n");
  return patch.length < after.length ? patch : after;
}
