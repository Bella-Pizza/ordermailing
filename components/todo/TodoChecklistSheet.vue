<template>
  <TodoSheet :open="open" :title="task ? taskTitle(task, t, locale) : ''" @close="emit('close')">
    <template v-if="task?.checklist">
      <div class="progress" role="progressbar" :aria-valuenow="doneCount" aria-valuemin="0" :aria-valuemax="total" :aria-label="t('todo.checklist.progress', { done: doneCount, total })">
        <div class="progress-text">
          <span class="progress-count">{{ doneCount }} / {{ total }}</span>
          <span>{{ t("todo.checklist.done") }}</span>
        </div>
        <div class="bar"><div class="bar-fill" :style="{ transform: `scaleX(${total ? doneCount / total : 0})` }" /></div>
      </div>

      <p v-if="isFill" class="fill-hint">{{ t("todo.stock.fill.hint") }}</p>

      <ul class="items">
        <li v-for="(item, index) in task.checklist" :key="`${index}-${item.name}`">
          <button
            class="item state-layer"
            :class="{ done: item.done }"
            type="button"
            role="checkbox"
            :aria-checked="item.done"
            @click="emit('toggle', index, !item.done)"
          >
            <span class="box" aria-hidden="true"><Check :size="18" :stroke-width="3" /></span>
            <span class="name">
              {{ item.name }}
              <span v-if="partsText(item)" class="parts">{{ partsText(item) }}</span>
            </span>
            <span v-if="item.qty !== null" class="qty">
              {{ isPrep ? `× ${formatQty(item.qty)}` : t("todo.checklist.max", { n: item.qty }) }}
            </span>
          </button>
        </li>
      </ul>

      <button v-if="isFill && doneCount < total" class="finish-partial state-layer" type="button" @click="emit('finish')">
        {{ t("todo.stock.fill.finish", { n: total - doneCount }) }}
      </button>

      <div class="actions">
        <button v-if="task.recurringId && !isPrep" class="text-button state-layer" type="button" @click="emit('editSeries', task.recurringId)">
          <Repeat :size="18" aria-hidden="true" />
          {{ t("todo.recurring.editSeries") }}
        </button>
        <button v-if="!isPrep" class="text-button state-layer" type="button" @click="emit('editTask', task)">
          <Pencil :size="18" aria-hidden="true" />
          {{ t("todo.checklist.editTask") }}
        </button>
      </div>
    </template>
  </TodoSheet>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { Check, Pencil, Repeat } from "lucide-vue-next";
import TodoSheet from "./TodoSheet.vue";
import { taskTitle, type ChecklistItem, type TodoTask } from "@/lib/todoApi";
import { formatQty } from "@/lib/stockCalc";
import { useLocale } from "@/lib/useLocale";

const props = defineProps<{ open: boolean; task: TodoTask | null }>();
const emit = defineEmits<{
  close: [];
  /** Finish the task although some items are still open (a fill-up the fridge couldn't fully supply) */
  finish: [];
  toggle: [index: number, done: boolean];
  editTask: [task: TodoTask];
  editSeries: [recurringId: string];
}>();
const { t, locale } = useLocale();

// The stock card's "to prepare" list is made from a count, so it isn't edited like other tasks
// The fill-up list and the final list are both stock lists: amounts to prepare, not a limit, and no editing.
const isPrep = computed(() => props.task?.stock?.kind === "prep" || props.task?.stock?.kind === "fill");

/** Where a prepared quantity is missing: "cold room 2 · makeline 1" */
// "6 Chorizo (2 Makeline)": how much of the total is for the makeline; the rest is for the fridge.
const partsText = (item: ChecklistItem) =>
  item.parts?.makeline ? t("todo.stock.parts.makeline", { n: formatQty(item.parts.makeline) }) : "";

// Filling up the makeline is not always possible: the fridge may be out of a product.
// What was filled is ticked; the rest can be left, and the recount finds what is still missing.
const isFill = computed(() => props.task?.stock?.kind === "fill");

const total = computed(() => props.task?.checklist?.length ?? 0);
const doneCount = computed(() => props.task?.checklist?.filter((i) => i.done).length ?? 0);
</script>

<style scoped>
.fill-hint {
  margin-bottom: 10px;
  color: var(--on-surface-variant);
  font-size: 14px;
}

.finish-partial {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 56px;
  margin-top: 12px;
  padding: 0 20px;
  border-radius: 28px;
  background: var(--primary-container);
  color: var(--on-primary-container);
  font-size: 16px;
  font-weight: 600;
}

.progress {
  position: sticky;
  top: -8px;
  z-index: 1;
  padding: 4px 0 12px;
  background: var(--surface-low);
}

.progress-text {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 8px;
  color: var(--on-surface-variant);
  font-size: 14px;
}

.progress-count {
  color: var(--on-surface);
  font-size: 22px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.bar {
  height: 8px;
  overflow: hidden;
  border-radius: 4px;
  background: var(--surface-high);
}

.bar-fill {
  height: 100%;
  border-radius: 4px;
  background: var(--primary);
  transform-origin: left;
  transition: transform 300ms var(--ease-emphasized);
}

.items {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.item {
  display: flex;
  align-items: center;
  gap: 14px;
  width: 100%;
  min-height: 56px;
  padding: 8px 12px;
  border-radius: 14px;
  text-align: left;
}

.box {
  flex: none;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border: 2px solid var(--outline);
  border-radius: 8px;
  color: transparent;
  transition:
    background-color 120ms linear,
    border-color 120ms linear,
    color 120ms linear;
}

.done .box {
  border-color: var(--primary);
  background: var(--primary);
  color: var(--on-primary);
}

.name {
  flex: 1;
  min-width: 0;
  font-size: 17px;
  overflow-wrap: anywhere;
}

.done .name {
  color: var(--on-surface-variant);
  text-decoration: line-through;
}

.parts {
  display: block;
  color: var(--on-surface-variant);
  font-size: 13px;
  font-weight: 400;
}

.qty {
  flex: none;
  min-width: 64px;
  padding: 4px 10px;
  border-radius: 10px;
  background: var(--surface-high);
  font-size: 15px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  text-align: center;
}

.done .qty {
  opacity: 0.55;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 16px;
}

.text-button {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 48px;
  padding: 0 16px;
  border: 1px solid var(--outline-variant);
  border-radius: 24px;
  color: var(--primary);
  font-weight: 600;
}
</style>
