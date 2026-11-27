// Client for the public /todo page. Separate from apiFetch on purpose: that attaches
// a Firebase login, which the people using this page don't have.

export type Importance = 1 | 2 | 3;

export type TodoStore = { id: string; name: string };

export type TodoTask = {
  id: string;
  title: string;
  dueDate: string;
  importance: Importance;
  categoryId: string;
  categoryName: string;
  categoryHue: number;
  completedAt: string | null;
  createdAt: string;
  /** Set when this task is one day's copy of a recurring task */
  recurringId?: string;
  /** That day's items to tick off, when the recurring task has a checklist */
  checklist?: ChecklistItem[] | null;
  /**
   * Set on the stock card's own tasks, one chain per open day: counting the makeline,
   * filling it up, recounting it, counting the fridge, and the final list to prepare.
   * Desserts have a short chain of their own: counting them, and the list to make.
   * `done`/`total` are how far a count has got, filled in by the server for count cards.
   */
  stock?: {
    /** count: "Count Makeline", "Recount Makeline" or "Count fridge"; fill: "Fill up Makeline"; prep: the final list */
    kind: "count" | "fill" | "prep";
    /** The place a count counts. The makeline is counted twice: round 1 before filling it up, round 2 after. */
    location?: Location;
    round?: 1 | 2;
    targetDate: string;
    done?: number;
    total?: number;
  };
};

export type ChecklistItem = {
  name: string;
  qty: number | null;
  done: boolean;
  /** On a "to prepare" list: how much of the quantity is missing in each place */
  parts?: { chambre?: number; makeline?: number };
};
/** Quantity per weekday, keyed "1" (Monday) to "7" (Sunday). No quantities: on every day. */
export type ChecklistTemplateItem = { name: string; qty: Record<string, number> };

/** Key the checklist editor uses for the one amount of a task on a single date */
export const SINGLE_AMOUNT = "q";
/** A row in the checklist editor: amounts keyed by weekday, or SINGLE_AMOUNT for one date. */
export type EditorItem = { name: string; qty: Record<string, number>; done?: boolean };

/** 1 = Monday ... 7 = Sunday */
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export const WEEKDAYS: Weekday[] = [1, 2, 3, 4, 5, 6, 7];

export type RecurringTask = {
  id: string;
  title: string;
  days: Weekday[];
  importance: Importance;
  categoryId: string;
  categoryName: string;
  categoryHue: number;
  checklist?: ChecklistTemplateItem[] | null;
};

export type TodoCategory = { id: string; name: string; hue: number };

export type TodoBoardData = {
  storeName: string;
  open: TodoTask[];
  completed: TodoTask[];
  categories: TodoCategory[];
  recurring: RecurringTask[];
};

export type TaskInput = {
  title: string;
  dueDate: string;
  importance: Importance;
  category: string;
  checklist?: ChecklistItem[] | null;
};
export type RecurringInput = {
  title: string;
  days: Weekday[];
  importance: Importance;
  category: string;
  checklist: ChecklistTemplateItem[] | null;
};

export class TodoApiError extends Error {
  constructor(
    public status: number,
    public retryAfterSeconds?: number,
  ) {
    super(`Request failed with status ${status}`);
  }
}

async function request<T>(
  path: string,
  init: { method?: string; body?: unknown; token?: string; keepalive?: boolean } = {},
): Promise<T> {
  const res = await fetch(`/api/todo${path}`, {
    method: init.method ?? "GET",
    keepalive: init.keepalive,
    headers: {
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(init.token ? { "X-Todo-Token": init.token } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new TodoApiError(res.status, data?.retryAfterSeconds);
  }
  return res.json() as Promise<T>;
}

export const fetchTodoStores = () => request<TodoStore[]>("/stores");

export const verifyPin = (storeId: string, pin: string) =>
  request<{ token: string }>(`/stores/${storeId}/verify`, { method: "POST", body: { pin } });

// `today` is the store's own date: the server uses it to create today's and
// tomorrow's copies of recurring tasks.
export const fetchBoard = (storeId: string, token: string, today: string) =>
  request<TodoBoardData>(`/stores/${storeId}/board?today=${today}`, { token });

// ─── Stock card ───────────────────────────────────────────────────────────────
export type { Location, StockCounts, StockItem } from "./stockCalc";
import type { Location, StockCounts, StockItem } from "./stockCalc";

export const fetchStock = (storeId: string, token: string) =>
  request<{ items: StockItem[]; openWeekdays: number[] }>(`/stores/${storeId}/stock`, { token });

export const createStockItem = (
  storeId: string,
  token: string,
  body: { name: string; chambre?: Record<string, number>; makeline?: Record<string, number>; dessert?: Record<string, number> },
) => request<StockItem>(`/stores/${storeId}/stock/items`, { method: "POST", token, body });

/** Rename a product, or set single quantities (`{ chambre: { "3": 4 } }`); null clears one. */
export const updateStockItem = (
  storeId: string,
  token: string,
  itemId: string,
  patch: {
    name?: string;
    chambre?: Record<string, number | null>;
    makeline?: Record<string, number | null>;
    dessert?: Record<string, number | null>;
  },
) => request<{ ok: true }>(`/stores/${storeId}/stock/items/${itemId}`, { method: "PATCH", token, body: patch });

export const deleteStockItem = (storeId: string, token: string, itemId: string) =>
  request<{ ok: true }>(`/stores/${storeId}/stock/items/${itemId}`, { method: "DELETE", token });

export const fetchStockCount = (storeId: string, token: string, date: string, round: 1 | 2 = 1) =>
  request<{ targetDate: string; counts: StockCounts; only: string[] | null }>(`/stores/${storeId}/stock/counts/${date}?round=${round}`, { token });

export const setStockCount = (
  storeId: string,
  token: string,
  date: string,
  itemId: string,
  location: Location,
  value: number | null,
  round: 1 | 2 = 1,
) =>
  request<{ ok: true }>(`/stores/${storeId}/stock/counts/${date}`, {
    method: "PATCH",
    token,
    body: { itemId, location, value, round },
  });

/** What finishing a count made next: the fill-up list, the next count, or the final list. */
export type StockStepResult = { message: "fill" | "full" | "recounted" | "prep" | "none" | "make" | "nomake"; count: number };

export const finishStockCount = (storeId: string, token: string, date: string, location: Location, round: 1 | 2 = 1) =>
  request<StockStepResult>(`/stores/${storeId}/stock/counts/${date}/finish`, {
    method: "POST",
    token,
    body: { location, round },
  });

export const createRecurring = (storeId: string, token: string, input: RecurringInput) =>
  request<RecurringTask>(`/stores/${storeId}/recurring`, { method: "POST", token, body: input });

export const updateRecurring = (storeId: string, token: string, id: string, input: RecurringInput, today: string) =>
  request<RecurringTask>(`/stores/${storeId}/recurring/${id}`, { method: "PATCH", token, body: { ...input, today } });

export const deleteRecurring = (storeId: string, token: string, id: string, today: string) =>
  request<{ ok: true }>(`/stores/${storeId}/recurring/${id}?today=${today}`, { method: "DELETE", token });

export const createTask = (storeId: string, token: string, input: TaskInput) =>
  request<TodoTask>(`/stores/${storeId}/tasks`, { method: "POST", token, body: input });

export const updateTask = (
  storeId: string,
  token: string,
  taskId: string,
  patch: Partial<TaskInput> & { completed?: boolean; checkItem?: { index: number; done: boolean } },
) => request<TodoTask>(`/stores/${storeId}/tasks/${taskId}`, { method: "PATCH", token, body: patch });

export const deleteTask = (storeId: string, token: string, taskId: string, keepalive = false) =>
  request<{ ok: true }>(`/stores/${storeId}/tasks/${taskId}`, { method: "DELETE", token, keepalive });

// ─── Remembered access ────────────────────────────────────────────────────────
// Storage can throw in private windows. The page still works then; the browser
// just asks for the PIN again next time.
const TOKENS_KEY = "todo_access_tokens";
const LAST_STORE_KEY = "todo_last_store";

function readJson<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") as T | null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* see above */
  }
}

export const getStoredToken = (storeId: string) => readJson<Record<string, string>>(TOKENS_KEY)?.[storeId] ?? null;

export function storeToken(storeId: string, token: string) {
  writeJson(TOKENS_KEY, { ...readJson<Record<string, string>>(TOKENS_KEY), [storeId]: token });
}

export function forgetToken(storeId: string) {
  const tokens = readJson<Record<string, string>>(TOKENS_KEY) ?? {};
  delete tokens[storeId];
  writeJson(TOKENS_KEY, tokens);
}

export const getLastStore = () => readJson<TodoStore>(LAST_STORE_KEY);
export const setLastStore = (store: TodoStore | null) => writeJson(LAST_STORE_KEY, store);

// ─── Dates ────────────────────────────────────────────────────────────────────
// Due dates are plain local calendar days, so "today" means today in the store.
export function isoDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return isoDay(new Date(y, m - 1, d + days));
}

export function parseDay(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}

export const weekdayOf = (iso: string) => (parseDay(iso).getDay() || 7) as Weekday;

/**
 * What a task is called on screen. The stock card's own tasks are named here, in the
 * viewer's language, because the server can't know which one that is.
 */
export function taskTitle(
  task: TodoTask,
  t: (key: string, params?: Record<string, string | number>) => string,
  locale: string,
): string {
  if (!task.stock) return task.title;
  const day = weekdayName(weekdayOf(task.stock.targetDate), locale);
  if (task.stock.kind === "fill") return t("todo.stock.fillTitle");
  if (task.stock.kind === "prep") {
    // A list from before the chain was made per place has one: it keeps its own title.
    const key = task.stock.location ? `todo.stock.prepTitle.${task.stock.location}` : "todo.stock.prepTitle";
    return t(key, { day });
  }
  const place = task.stock.location;
  const step = place === "chambre" || place === "dessert" ? place : task.stock.round === 2 ? "recount" : "makeline";
  return t(`todo.stock.countTitle.${step}`, { day });
}

/** Full day name, e.g. for screen readers next to the two-letter abbreviation. */
export function weekdayName(day: Weekday, locale: string): string {
  // 1 January 2024 was a Monday
  return new Intl.DateTimeFormat(locale, { weekday: "long" }).format(new Date(2024, 0, day));
}
