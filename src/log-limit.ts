/** Caps activity lines per time window so foreign traffic cannot flood the log file. */
export function limitLines(write: (line: string) => void, max: number, windowMs: number, now: () => number = Date.now) {
  let start = now();
  let used = 0;
  let dropped = 0;
  return (line: string): void => {
    if (now() - start >= windowMs) {
      if (dropped > 0) write(`activity log limited, dropped=${dropped}`);
      start = now();
      used = 0;
      dropped = 0;
    }
    if (used < max) {
      used++;
      write(line);
    } else {
      dropped++;
    }
  };
}
