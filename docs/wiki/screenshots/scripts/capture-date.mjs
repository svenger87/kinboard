// capture-date.mjs — the one "today" every screenshot is taken on.
//
// A neutral day: the second Monday of September of the current year, 10:30
// local time. No festival, no seasonal holiday countdown, school in session,
// a believable mid-morning on a school day. CAPTURE_DATE=YYYY-MM-DD picks
// another day. The seed (todos, meal plans) and the Playwright clock both
// use it, so "today" in the data and on screen agree.

export function captureDay() {
  const fixed = process.env.CAPTURE_DATE;
  if (fixed) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fixed)) throw new Error(`CAPTURE_DATE=${fixed}: expected YYYY-MM-DD`);
    return fixed;
  }
  const year = new Date().getFullYear();
  const d = new Date(Date.UTC(year, 8, 1));
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
  d.setUTCDate(d.getUTCDate() + 7);
  return d.toISOString().slice(0, 10);
}

/** The capture moment as a local Date (10:30 on captureDay()). */
export function captureMoment() {
  const [y, m, day] = captureDay().split("-").map(Number);
  return new Date(y, m - 1, day, 10, 30, 0, 0);
}
