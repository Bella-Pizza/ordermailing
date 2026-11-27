// Stock card maths, shared by the server (what to prepare once a count is finished)
// and by the page (the same numbers live while counting), so the two always agree.
//
// Each product has an ideal quantity per weekday in up to three places: the back storage
// ("chambre froide"), the little service fridge in front ("makeline") and the desserts
// ("dessert": a short list of its own, counted and made up apart). Each place
// is counted on its own and topped up to its own ideal: what is missing there is
// ideal - counted, never below 0. The tasks that follow from the counts are made on
// the server (server/stock.ts).

export type Location = "chambre" | "makeline" | "dessert";
export const LOCATIONS: readonly Location[] = ["chambre", "makeline", "dessert"];

export type StockItem = {
  id: string;
  name: string;
  order: number;
  /** Ideal quantity per weekday, keyed "1" (Monday) to "7" (Sunday). A missing day is 0. */
  chambre: Record<string, number>;
  makeline: Record<string, number>;
  dessert: Record<string, number>;
};

/** What was counted, per product and place. A missing entry hasn't been counted yet. */
export type StockCounts = Record<string, Partial<Record<Location, number>>>;

export const MAX_QTY = 9999;

/** Quantities are whole numbers or halves: containers are counted as 1, 1/2, 2... */
export const isQty = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= MAX_QTY && Number.isInteger(n * 2);

export const idealOf = (item: StockItem, location: Location, weekday: number): number =>
  item[location]?.[String(weekday)] ?? 0;

// ─── Dates ────────────────────────────────────────────────────────────────────
// Plain ISO dates (YYYY-MM-DD), worked out in UTC so a machine's time zone can't shift them.

export function weekdayOfIso(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() || 7;
}

export function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Weekdays with any ideal quantity. A day where everything is 0 is a closed day. */
export function openWeekdays(items: StockItem[]): number[] {
  return [1, 2, 3, 4, 5, 6, 7].filter((day) =>
    items.some((item) => LOCATIONS.some((location) => idealOf(item, location, day) > 0)),
  );
}

/** The next open date after `iso`: the day a count made on `iso` prepares for. */
export function nextOpenDate(iso: string, open: number[]): string | null {
  if (!open.length) return null;
  for (let i = 1; i <= 7; i++) {
    const date = addDaysIso(iso, i);
    if (open.includes(weekdayOfIso(date))) return date;
  }
  return null;
}

// ─── Counting and what to prepare ─────────────────────────────────────────────

export type LocationLine = {
  ideal: number;
  /** null: not counted yet */
  counted: number | null;
  /** How far under the ideal; 0 when at or over it; null until counted */
  missing: number | null;
};

export type StockLine = {
  item: StockItem;
  /** null: nothing to count in that place on this weekday */
  chambre: LocationLine | null;
  makeline: LocationLine | null;
  dessert: LocationLine | null;
};

const byOrder = (a: StockItem, b: StockItem) => a.order - b.order || a.name.localeCompare(b.name);

/** The products to count for a weekday, in order, each with its two places. */
export function stockLines(items: StockItem[], counts: StockCounts, weekday: number): StockLine[] {
  return [...items].sort(byOrder).flatMap((item) => {
    const line = (location: Location): LocationLine | null => {
      const ideal = idealOf(item, location, weekday);
      if (ideal <= 0) return null;
      const counted = counts[item.id]?.[location] ?? null;
      return { ideal, counted, missing: counted === null ? null : Math.max(0, ideal - counted) };
    };
    const chambre = line("chambre");
    const makeline = line("makeline");
    const dessert = line("dessert");
    if (!chambre && !makeline && !dessert) return [];
    return [{ item, chambre, makeline, dessert }];
  });
}

/** How many (product, place) counts there are in total, and how many are done. One place, or both. */
export function countProgress(lines: StockLine[], only?: Location): { total: number; counted: number } {
  let total = 0;
  let counted = 0;
  for (const line of lines) {
    for (const location of only ? [only] : LOCATIONS) {
      const entry = line[location];
      if (!entry) continue;
      total++;
      if (entry.counted !== null) counted++;
    }
  }
  return { total, counted };
}

export type PrepEntry = {
  item: StockItem;
  /** How much is missing in that place */
  qty: number;
};

/** What to prepare for ONE place: every product counted there that is under its ideal. */
export function prepList(lines: StockLine[], location: Location): PrepEntry[] {
  return lines.flatMap((line) => {
    const missing = line[location]?.missing;
    return missing ? [{ item: line.item, qty: missing }] : [];
  });
}

// ─── Showing and typing quantities ────────────────────────────────────────────

/** 0.5 -> "½", 1.5 -> "1½", 3 -> "3" */
export function formatQty(n: number): string {
  const whole = Math.floor(n);
  if (n - whole !== 0.5) return String(whole);
  return whole === 0 ? "½" : `${whole}½`;
}

/**
 * Reads what someone typed: "2", "1,5", "½", "1½", "1/2", "1 1/2". Anything in
 * between rounds to the nearest half. null when it isn't a quantity.
 */
export function parseQty(raw: string): number | null {
  const text = raw.trim().replace(",", ".").replace(/\s+/g, " ");
  if (!text) return null;

  let value: number;
  let match: RegExpMatchArray | null;
  if ((match = text.match(/^(\d+)?\s?½$/))) {
    value = (match[1] ? Number(match[1]) : 0) + 0.5;
  } else if ((match = text.match(/^(?:(\d+) )?(\d+)\/(\d+)$/))) {
    value = (match[1] ? Number(match[1]) : 0) + Number(match[2]) / Number(match[3]);
  } else if (/^\d+(\.\d+)?$/.test(text)) {
    value = Number(text);
  } else {
    return null;
  }

  const rounded = Math.round(value * 2) / 2;
  return isQty(rounded) ? rounded : null;
}
