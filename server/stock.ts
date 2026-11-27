import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "./firebase-admin";
import {
  ALREADY_EXISTS,
  ID_PATTERN,
  MAX_OPEN,
  addDaysIso,
  cleanText,
  isValidDate,
  isoWeekday,
  pruneCategories,
  stockConfigOf,
  stockCountsOf,
  storeIdParam,
  tasksOf,
  useCategory,
} from "./todo-shared";
import {
  LOCATIONS,
  countProgress,
  isQty,
  nextOpenDate,
  openWeekdays,
  prepList,
  stockLines,
  weekdayOfIso,
  type Location,
  type StockCounts,
  type StockItem,
} from "../lib/stockCalc";

// The stock card. Per product, the ideal quantity for each weekday in two places (the
// back storage and the service fridge) lives in ONE document, stock/config, whose
// changes are field-level so two people editing different cells never overwrite each
// other. The day before every open day a chain of single tasks runs, each one made when
// the one before it is done:
//   1. "Count Makeline"    -> "Fill up Makeline", the same day, with the quantities set
//   2. "Fill up Makeline" ticked off -> "Recount Makeline"
//   3. "Recount Makeline"  -> "Count fridge"
//   4. "Count fridge"      -> "Prepare", the next open day: what is still missing in both
// Desserts are a short chain of their own, on every open day where a dessert has a quantity:
//   "Count desserts"       -> "Make desserts", the next open day: what is missing up to the max
// What each count finds missing is remembered on the count itself (stockCounts/{day}.memo).

const MAX_NAME = 60;
const MAX_ITEMS = 150;
const STOCK_CATEGORY = "Stock";

// Every step is an ordinary task with a fixed ID keyed on the day it prepares for, so a
// second device can't create a duplicate. Their titles are written by the page, in the
// viewer's language, so the stored one is only a neutral fallback.
const countCardId = (target: string) => `stockcount_${target}`; // step 1; old count cards had this ID too
const fillTaskId = (target: string) => `stockfill_${target}`;
const recountCardId = (target: string) => `stockrecount_${target}`;
const fridgeCardId = (target: string) => `stockcountfridge_${target}`;
const finalTaskId = (target: string) => `stockfinal_${target}`;
const dessertCardId = (target: string) => `stockcountdessert_${target}`;
const makeTaskId = (target: string) => `stockmake_${target}`;

const hasDessert = (items: StockItem[], weekday: number) => items.some((item) => (item.dessert[String(weekday)] ?? 0) > 0);
/** Bumped when the tasks change shape, so the first cards still waiting are rebuilt once. */
const CARDS_VERSION = 3;

type Round = 1 | 2;
const roundOf = (value: unknown): Round => (value === 2 || value === "2" ? 2 : 1);
/** The first count of the makeline and the fridge is kept in `counts`; the recount of the makeline in `recount`. */
const countsField = (round: Round) => (round === 2 ? "recount" : "counts");

type StepFields = {
  title: string;
  dueDate: string;
  importance: number;
  checklist?: { name: string; qty: number; done: boolean; parts?: Partial<Record<Location, number>> }[];
  stock: Record<string, unknown>;
};

/** Makes one step of the chain, unless it already exists (another device was first, or it was made and finished). */
async function makeStep(storeId: string, id: string, fields: StepFields) {
  const category = await useCategory(storeId, STOCK_CATEGORY);
  await tasksOf(storeId)
    .doc(id)
    .create({
      ...fields,
      checklist: fields.checklist ?? null,
      categoryId: category.id,
      categoryName: category.name,
      categoryHue: category.hue,
      completedAt: null,
      createdAt: new Date().toISOString(),
    })
    .catch((err) => {
      if (err.code !== ALREADY_EXISTS) throw err;
    });
  await pruneCategories(storeId, category.id);
}

/**
 * The recount only covers the products that were short on the first count, the ones on the
 * fill-up list: a product that was already at its ideal has nothing to recount. null: no
 * list to go by, so every product is counted.
 */
const recountOnly = (data: Record<string, any> | undefined): Set<string> | null =>
  data?.memo?.fill ? new Set(Object.keys(data.memo.fill)) : null;

/**
 * Writes a "to do" list task: made when there is something on it, updated in place on a
 * recount (what was ticked off stays ticked, by product), removed when nothing is left, and
 * left alone once it has been finished.
 */
async function upsertList(
  storeId: string,
  id: string,
  list: { name: string; qty: number; parts?: Partial<Record<Location, number>> }[],
  fields: () => Omit<StepFields, "checklist">,
) {
  const ref = tasksOf(storeId).doc(id);
  const existing = await ref.get();
  if (existing.exists && existing.data()!.completedAt) return; // a recount doesn't reopen finished work
  if (!list.length) {
    if (existing.exists) await ref.delete();
    return;
  }
  const ticked = new Set(((existing.data()?.checklist ?? []) as { name: string; done: boolean }[]).filter((i) => i.done).map((i) => i.name));
  const checklist = list.map((entry) => ({
    name: entry.name,
    qty: entry.qty,
    done: ticked.has(entry.name),
    ...(entry.parts ? { parts: entry.parts } : {}),
  }));
  if (existing.exists) await ref.update({ checklist });
  else await makeStep(storeId, id, { ...fields(), checklist });
}

const countStep = (target: string, dueDate: string, location: Location, round: Round): StepFields => ({
  title: "Stock count",
  dueDate,
  importance: 2,
  stock: { kind: "count", location, round, targetDate: target },
});

type RawItem = {
  name: string;
  order?: number;
  chambre?: Record<string, number>;
  makeline?: Record<string, number>;
  dessert?: Record<string, number>;
};

function toItems(raw: Record<string, RawItem> | undefined): StockItem[] {
  return Object.entries(raw ?? {})
    .map(([id, value]) => ({
      id,
      name: value.name,
      order: value.order ?? 0,
      chambre: value.chambre ?? {},
      makeline: value.makeline ?? {},
      dessert: value.dessert ?? {},
    }))
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

export type StockConfig = {
  items: StockItem[];
  /** The last day count cards were made for, so a card someone deleted doesn't come back */
  cardsThrough: string | null;
  /** Which weekdays were open ("134567") when those cards were made */
  openSignature: string | null;
  cardsVersion: number;
};

export async function loadStockConfig(storeId: string): Promise<StockConfig> {
  const data = (await stockConfigOf(storeId).get()).data();
  return {
    items: toItems(data?.items),
    cardsThrough: (data?.cardsThrough as string | undefined) ?? null,
    openSignature: (data?.openSignature as string | undefined) ?? null,
    cardsVersion: (data?.cardsVersion as number | undefined) ?? 1,
  };
}

// ─── Input checks ─────────────────────────────────────────────────────────────

/** `{ "3": 4, "5": null }`: a quantity per weekday, null clearing a day. */
function parseIdeals(value: unknown): Record<string, number | null> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HTTPException(400, { message: "Invalid quantities" });
  }
  const out: Record<string, number | null> = {};
  for (const [day, amount] of Object.entries(value)) {
    if (!/^[1-7]$/.test(day) || (amount !== null && !isQty(amount))) {
      throw new HTTPException(400, { message: "Invalid quantities" });
    }
    out[day] = amount as number | null;
  }
  return out;
}

const withoutNulls = (ideals: Record<string, number | null>) =>
  Object.fromEntries(Object.entries(ideals).filter(([, amount]) => amount !== null)) as Record<string, number>;

function itemIdParam(c: any): string {
  const id = c.req.param("itemId");
  if (!ID_PATTERN.test(id)) throw new HTTPException(404, { message: "Product not found" });
  return id;
}

/** The day a count is for. Kept within a couple of months of now, so nobody can fill the database with junk dates. */
function targetDateParam(c: any): string {
  const date = c.req.param("date");
  if (!isValidDate(date)) throw new HTTPException(404, { message: "Not found" });
  if (Math.abs(Date.parse(`${date}T00:00:00Z`) - Date.now()) > 60 * 86_400_000) {
    throw new HTTPException(404, { message: "Not found" });
  }
  return date;
}

// ─── Routes (mounted under /stores/:storeId/stock, behind the PIN token) ──────

export const stockRouter = new Hono();

// GET / — every product with its ideal quantities
stockRouter.get("/", async (c) => {
  const { items } = await loadStockConfig(storeIdParam(c));
  return c.json({ items, openWeekdays: openWeekdays(items) });
});

// POST /items — add a product
stockRouter.post("/items", async (c) => {
  const storeId = storeIdParam(c);
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const name = cleanText(body.name);
  if (!name || name.length > MAX_NAME) throw new HTTPException(400, { message: "Invalid name" });
  const chambre = withoutNulls(parseIdeals(body.chambre));
  const makeline = withoutNulls(parseIdeals(body.makeline));
  const dessert = withoutNulls(parseIdeals(body.dessert));

  const id = db.collection("ids").doc().id;
  const ref = stockConfigOf(storeId);
  const item = await db.runTransaction(async (tx) => {
    const existing = Object.values((await tx.get(ref)).data()?.items ?? {}) as RawItem[];
    if (existing.length >= MAX_ITEMS) throw new HTTPException(400, { message: "Too many products" });
    const order = existing.reduce((highest, entry) => Math.max(highest, entry.order ?? 0), 0) + 1;
    const created = { name, order, chambre, makeline, dessert };
    tx.set(ref, { items: { [id]: created }, updatedAt: new Date().toISOString() }, { merge: true });
    return created;
  });
  return c.json({ id, ...item }, 201);
});

// PATCH /items/:itemId — rename, or change single quantities
stockRouter.patch("/items/:itemId", async (c) => {
  const storeId = storeIdParam(c);
  const itemId = itemIdParam(c);
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));

  const name = "name" in body ? cleanText(body.name) : null;
  if (name !== null && (!name || name.length > MAX_NAME)) throw new HTTPException(400, { message: "Invalid name" });
  const ideals: Record<Location, Record<string, number | null>> = {
    chambre: parseIdeals(body.chambre),
    makeline: parseIdeals(body.makeline),
    dessert: parseIdeals(body.dessert),
  };

  const ref = stockConfigOf(storeId);
  await db.runTransaction(async (tx) => {
    // Checked first: updating a path under a deleted product would bring back a nameless ghost of it.
    if (!(await tx.get(ref)).data()?.items?.[itemId]) throw new HTTPException(404, { message: "Product not found" });
    const update: Record<string, unknown> = { updatedAt: new Date().toISOString() };
    if (name !== null) update[`items.${itemId}.name`] = name;
    for (const location of LOCATIONS) {
      for (const [day, amount] of Object.entries(ideals[location])) {
        update[`items.${itemId}.${location}.${day}`] = amount === null ? FieldValue.delete() : amount;
      }
    }
    tx.update(ref, update);
  });
  return c.json({ ok: true });
});

// DELETE /items/:itemId
stockRouter.delete("/items/:itemId", async (c) => {
  const storeId = storeIdParam(c);
  const itemId = itemIdParam(c);
  await stockConfigOf(storeId)
    .update({ [`items.${itemId}`]: FieldValue.delete(), updatedAt: new Date().toISOString() })
    .catch((err) => {
      if (err.code !== 5) throw err; // 5 = no config yet: nothing to delete
    });
  return c.json({ ok: true });
});

// GET /counts/:date?round=2 — what has been counted for the day `date` so far
stockRouter.get("/counts/:date", async (c) => {
  const date = targetDateParam(c);
  const data = (await stockCountsOf(storeIdParam(c)).doc(date).get()).data();
  const round = roundOf(c.req.query("round"));
  const only = round === 2 ? recountOnly(data) : null;
  return c.json({
    targetDate: date,
    counts: (data?.[countsField(round)] ?? {}) as StockCounts,
    only: only ? [...only] : null,
  });
});

// PATCH /counts/:date — set (or clear, with null) ONE product's count in ONE place.
// A merge of a single nested field, so two phones counting different places don't clash.
stockRouter.patch("/counts/:date", async (c) => {
  const storeId = storeIdParam(c);
  const date = targetDateParam(c);
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const { itemId, location, value } = body as { itemId?: unknown; location?: unknown; value?: unknown };
  const round = roundOf(body.round);

  if (typeof itemId !== "string" || !ID_PATTERN.test(itemId)) throw new HTTPException(400, { message: "Invalid product" });
  if (!LOCATIONS.includes(location as Location) || (round === 2 && location !== "makeline")) {
    throw new HTTPException(400, { message: "Invalid place" });
  }
  if (value !== null && !isQty(value)) throw new HTTPException(400, { message: "Invalid quantity" });

  const { items } = await loadStockConfig(storeId);
  if (!items.some((item) => item.id === itemId)) throw new HTTPException(404, { message: "Product not found" });

  await stockCountsOf(storeId)
    .doc(date)
    .set(
      {
        targetDate: date,
        [countsField(round)]: { [itemId]: { [location as string]: value === null ? FieldValue.delete() : value } },
        updatedAt: new Date().toISOString(),
      },
      { merge: true },
    );
  return c.json({ ok: true });
});

// POST /counts/:date/finish { location, round } — one count is done. What it found
// missing is remembered, and the next task in the chain appears.
stockRouter.post("/counts/:date/finish", async (c) => {
  const storeId = storeIdParam(c);
  const date = targetDateParam(c);
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  if (!LOCATIONS.includes(body.location as Location)) throw new HTTPException(400, { message: "Invalid place" });
  const place = body.location as Location;
  const round = roundOf(body.round);
  if (round === 2 && place !== "makeline") throw new HTTPException(400, { message: "Invalid place" });

  const stepId =
    place === "dessert" ? dessertCardId(date) : place === "chambre" ? fridgeCardId(date) : round === 2 ? recountCardId(date) : countCardId(date);
  const countsRef = stockCountsOf(storeId).doc(date);
  const [{ items }, countSnap, stepSnap] = await Promise.all([
    loadStockConfig(storeId),
    countsRef.get(),
    tasksOf(storeId).doc(stepId).get(),
  ]);
  const data = countSnap.data();
  const only = round === 2 ? recountOnly(data) : null;
  const lines = stockLines(items, (data?.[countsField(round)] ?? {}) as StockCounts, weekdayOfIso(date)).filter(
    (line) => !only || only.has(line.item.id),
  );
  const mine = countProgress(lines, place);
  if (!mine.total) throw new HTTPException(409, { message: "Nothing to count for that day" });
  if (mine.counted < mine.total) return c.json({ error: "incomplete", remaining: mine.total - mine.counted }, 409);

  // What this count found missing, by product, remembered for the final list.
  const entries = prepList(lines, place);
  const missing = Object.fromEntries(entries.map((entry) => [entry.item.id, entry.qty]));
  const memoKey = place === "chambre" ? "chambre" : place === "dessert" ? "dessert" : round === 2 ? "makeline" : "fill";
  await countsRef.update({ [`memo.${memoKey}`]: missing, updatedAt: new Date().toISOString() });

  // The makeline steps happen the day it was counted; the final list is for the open day itself.
  const dueDate = (stepSnap.data()?.dueDate as string | undefined) ?? addDaysIso(date, -1);
  let message: "fill" | "full" | "recounted" | "prep" | "none" | "make" | "nomake";
  let count = 0;

  if (place === "makeline" && round === 1) {
    if (entries.length) {
      await makeStep(storeId, fillTaskId(date), {
        title: "Fill up Makeline",
        dueDate,
        importance: 3,
        checklist: entries.map((entry) => ({ name: entry.item.name, qty: entry.qty, done: false })),
        stock: { kind: "fill", location: "makeline", targetDate: date },
      });
      message = "fill";
      count = entries.length;
    } else {
      // Already full: nothing to fill, so nothing to recount either.
      await countsRef.update({ "memo.makeline": {} });
      await makeStep(storeId, fridgeCardId(date), countStep(date, dueDate, "chambre", 1));
      message = "full";
    }
  } else if (place === "makeline") {
    await makeStep(storeId, fridgeCardId(date), countStep(date, dueDate, "chambre", 1));
    message = "recounted";
  } else if (place === "dessert") {
    // Desserts: what is missing up to the max is made on the next open day.
    const list = entries.map((entry) => ({ name: entry.item.name, qty: entry.qty }));
    await upsertList(storeId, makeTaskId(date), list, () => ({
      title: "Make desserts",
      dueDate: date,
      importance: 3,
      stock: { kind: "prep", location: "dessert", targetDate: date },
    }));
    message = list.length ? "make" : "nomake";
    count = list.length;
  } else {
    // The last count: what is still missing in the makeline and in the fridge, added up.
    const makeline = (data?.memo?.makeline ?? {}) as Record<string, number>;
    const total = items.flatMap((item) => {
      const part = makeline[item.id] ?? 0;
      const qty = part + (missing[item.id] ?? 0);
      return qty > 0 ? [{ name: item.name, qty, parts: part > 0 ? { makeline: part } : undefined }] : [];
    });
    await upsertList(storeId, finalTaskId(date), total, () => ({
      title: "Stock prep",
      dueDate: date,
      importance: 3,
      stock: { kind: "prep", targetDate: date },
    }));
    message = total.length ? "prep" : "none";
    count = total.length;
  }

  if (stepSnap.exists && stepSnap.data()!.completedAt === null) {
    await stepSnap.ref.update({ completedAt: new Date().toISOString() });
  }
  return c.json({ message, count });
});

/**
 * "Fill up Makeline" was ticked off or reopened. Done: the recount appears, to see what
 * the makeline is still missing. Reopened: the recount goes again, unless it was done.
 */
export async function onFillToggled(storeId: string, task: Record<string, any>, completed: boolean) {
  if (task.stock?.kind !== "fill") return;
  const target = task.stock.targetDate as string;
  const recount = tasksOf(storeId).doc(recountCardId(target));
  if (completed) {
    // A recount started on an earlier fill is stale now
    await stockCountsOf(storeId)
      .doc(target)
      .update({ recount: FieldValue.delete() })
      .catch((err) => {
        if (err.code !== 5) throw err; // 5 = nothing counted yet
      });
    await makeStep(storeId, recountCardId(target), countStep(target, task.dueDate, "makeline", 2));
  } else {
    const data = (await recount.get()).data();
    if (data && data.completedAt === null) await recount.delete();
  }
}

// ─── Used by the board ────────────────────────────────────────────────────────

/**
 * Puts today's and tomorrow's "Count Makeline" card on the board: on every open day, a
 * count for the next open day. The rest of the chain is made as each step is finished. A
 * day where every quantity is 0 is a closed day: it gets no card, and the count before
 * it is for the next open day instead.
 *
 * Cards are made once per day and then left alone, so a card someone deleted (say, for
 * a day off) doesn't come back. The exception is when days are opened or closed in the
 * settings: the cards still waiting are then rebuilt for the new week.
 */
export async function ensureStockCards(storeId: string, today: string, config: StockConfig) {
  const open = openWeekdays(config.items);
  // Desserts count too: adding the first dessert, or one on a new day, rebuilds the waiting cards once.
  const dessertDays = [1, 2, 3, 4, 5, 6, 7].filter((day) => hasDessert(config.items, day));
  const signature = open.join("") + (dessertDays.length ? `|${dessertDays.join("")}` : "");
  const tomorrow = addDaysIso(today, 1);

  const changed =
    (config.openSignature !== null && config.openSignature !== signature) || config.cardsVersion < CARDS_VERSION;
  if (changed) await removeUpcomingCountCards(storeId, today);

  if (!open.length) {
    if (changed) {
      await stockConfigOf(storeId).set({ cardsThrough: null, openSignature: signature, cardsVersion: CARDS_VERSION }, { merge: true });
    }
    return;
  }

  const through = changed ? null : config.cardsThrough;
  if (through && through >= tomorrow) return;

  const items = config.items;
  for (const date of [today, tomorrow]) {
    if (through && date <= through) continue;
    if (!open.includes(isoWeekday(date))) continue; // closed: nobody counts
    const target = nextOpenDate(date, open)!;
    // The makeline chain needs something in the makeline to count that day
    if (items.some((item) => (item.makeline[String(weekdayOfIso(target))] ?? 0) > 0)) {
      await makeStep(storeId, countCardId(target), countStep(target, date, "makeline", 1));
    }
    if (hasDessert(config.items, weekdayOfIso(target))) {
      await makeStep(storeId, dessertCardId(target), countStep(target, date, "dessert", 1));
    }
  }
  await stockConfigOf(storeId).set({ cardsThrough: tomorrow, openSignature: signature, cardsVersion: CARDS_VERSION }, { merge: true });
}

/**
 * Drops the first "Count Makeline" cards that are still waiting from today on, and the
 * locked fridge cards the earlier version made. What was counted stays on the count
 * itself, so a card that comes back for the same day picks it up again. Steps further
 * along the chain are never touched.
 */
async function removeUpcomingCountCards(storeId: string, today: string) {
  const snap = await tasksOf(storeId).where("completedAt", "==", null).limit(MAX_OPEN).get();
  const batch = db.batch();
  snap.docs
    .filter((doc) => doc.data().stock?.kind === "count" && doc.data().dueDate >= today)
    .filter((doc) => /^stock(count|fridge|countdessert)_/.test(doc.id))
    .forEach((doc) => batch.delete(doc.ref));
  await batch.commit();
}

/** Adds "counted / total" to each open count card, worked out from what's been counted so far. */
export async function withStockProgress(storeId: string, tasks: Record<string, any>[], config: StockConfig) {
  const cards = tasks.filter((task) => task.stock?.kind === "count");
  if (!cards.length) return;
  const snaps = await Promise.all(cards.map((card) => stockCountsOf(storeId).doc(card.stock.targetDate).get()));
  cards.forEach((card, index) => {
    const location: Location = card.stock.location === "chambre" || card.stock.location === "dessert" ? card.stock.location : "makeline";
    const round = roundOf(card.stock.round);
    const counts = (snaps[index].data()?.[countsField(round)] ?? {}) as StockCounts;
    const only = round === 2 ? recountOnly(snaps[index].data()) : null;
    const lines = stockLines(config.items, counts, weekdayOfIso(card.stock.targetDate)).filter(
      (line) => !only || only.has(line.item.id),
    );
    const { total, counted } = countProgress(lines, location);
    card.stock = { ...card.stock, location, round, total, done: counted };
  });
}

/**
 * Copies one store's stock settings to another, but only when the target has none yet:
 * a store that has already tuned its own quantities is never overwritten.
 */
export async function copyStockConfig(sourceStoreId: string, targetStoreId: string): Promise<"copied" | "skipped" | "none"> {
  const [source, target] = await Promise.all([loadStockConfig(sourceStoreId), loadStockConfig(targetStoreId)]);
  if (!source.items.length) return "none";
  if (target.items.length) return "skipped";
  const items = Object.fromEntries(
    source.items.map((item) => [db.collection("ids").doc().id, { name: item.name, order: item.order, chambre: item.chambre, makeline: item.makeline, dessert: item.dessert }]),
  );
  await stockConfigOf(targetStoreId).set({ items, updatedAt: new Date().toISOString() }, { merge: true });
  return "copied";
}
