<script setup lang="ts">
/**
 * LCrew fork: THE CASES SCREEN. Every weapon case in the game, on the same
 * shelf the inventory uses — its toolbar (search, sort, card size) and its card
 * — and, once one is picked, the opening itself (CaseOpening.vue).
 *
 * Which case is open is the URL (/cases/<id>), like every other modal in the
 * plugin: App owns the route and hands it down as `caseId`.
 */
import { computed, onMounted, ref } from "vue";
import { LayoutGrid, Loader2, Package, Search, X } from "lucide-vue-next";
import CaseOpening from "./CaseOpening.vue";
import FilterDropdown from "./FilterDropdown.vue";
import ItemArt from "./ItemArt.vue";
import { fetchCases, type CaseSummary, type InventoryItem } from "../api";
import { usePersistedEnum, usePersistedNumber } from "../composables/usePersistedRef";
import { CARD_ART, glowStyle } from "../itemVisuals";
import { prefetchViewer3d } from "../viewer3dLazy";
import { warmCaseRoom } from "../caseRoom";

const props = defineProps<{ caseId: number | null; compact?: boolean }>();
const emit = defineEmits<{
  (e: "select", id: number | null): void;
  (e: "opened", inst: InventoryItem): void;
  (e: "discard", inst: InventoryItem): void;
  (e: "notify", message: string, kind: "error" | "success"): void;
}>();

const cases = ref<CaseSummary[]>([]);
const loading = ref(true);
onMounted(async () => {
  cases.value = await fetchCases();
  loading.value = false;
  // The opening ends on the item in 3D; get the viewer's code on its way.
  prefetchViewer3d();
  // And the Warehouse it starts in, so a first opening finds it there.
  warmCaseRoom();
});

const q = ref("");
const SORTS = ["newest", "oldest", "name"] as const;
type Sort = (typeof SORTS)[number];
const sort = usePersistedEnum<Sort>("cs2inv.caseSort", SORTS, "newest");
const cardSize = usePersistedNumber("cs2inv.caseCardSize", 164);

const shown = computed(() => {
  const needle = q.value.trim().toLowerCase();
  const list = needle ? cases.value.filter((c) => c.name.toLowerCase().includes(needle)) : [...cases.value];
  if (sort.value === "oldest") list.reverse();
  else if (sort.value === "name") list.sort((a, b) => a.name.localeCompare(b.name));
  return list;
});
const gridStyle = computed(() => ({
  display: "grid",
  gridTemplateColumns: `repeat(auto-fill, minmax(${props.compact ? Math.min(cardSize.value, 140) : cardSize.value}px, 1fr))`,
  gridAutoRows: `${(props.compact ? Math.min(cardSize.value, 140) : cardSize.value) + 64}px`,
}));

const open = computed(() => (props.caseId == null ? null : cases.value.find((c) => c.id === props.caseId) ?? null));
const kindOf = (c: CaseSummary) => (/terminal/i.test(c.name) ? "Terminal" : /package/i.test(c.name) ? "Package" : "Weapon Case");
</script>

<template>
  <!-- `isolate`: the opening below covers this tab at Z.previewStage, and
       without its own stacking context that 1400 competed with the whole page —
       it drew over the tab bar's tooltips, the gear panel and share menu
       (Z.popover) and the panel's own menus (user, 2026-12-08). Kept in here,
       it covers this tab and nothing else, like the loadout half in App.vue. -->
  <div class="relative isolate flex min-h-0 flex-1 flex-col">
    <!-- The inventory's toolbar, minus what a shelf of cases has no use for. -->
    <div class="flex min-h-[53px] flex-none flex-nowrap items-center gap-2.5 border-b border-border py-2.5" :class="compact ? 'px-3' : 'px-6'">
      <div class="relative w-[240px] min-w-[110px] shrink">
        <Search class="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          v-model="q"
          placeholder="Search cases…"
          class="h-8 w-full rounded-md border border-border bg-background pl-9 pr-8 text-f13 outline-none focus:border-[color:var(--acc)]"
        />
        <button
          v-if="q"
          class="absolute right-1 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded text-muted-foreground transition-colors hover:text-foreground"
          title="Clear search"
          @click="q = ''"
        ><X class="h-3.5 w-3.5" /></button>
      </div>
      <FilterDropdown
        :model-value="sort"
        prefix="Sort"
        class="shrink-0"
        :options="[{ value: 'newest', label: 'Newest' }, { value: 'oldest', label: 'Oldest' }, { value: 'name', label: 'Name' }]"
        @update:model-value="(v) => (sort = v as Sort)"
      />
      <span v-if="cases.length" class="shrink-0 font-mono text-f10 text-muted-foreground/60">
        {{ shown.length }}<template v-if="shown.length !== cases.length">/{{ cases.length }}</template>
      </span>
      <div class="ml-auto hidden shrink-0 items-center gap-2 text-muted-foreground xl:flex" title="Card size">
        <LayoutGrid class="h-3.5 w-3.5" />
        <input v-model.number="cardSize" type="range" min="132" max="280" step="4" class="w-24 accent-[#e0a24a]" />
      </div>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto" :class="compact ? 'p-3' : 'p-6'">
      <div v-if="loading" class="grid place-items-center py-20 text-muted-foreground"><Loader2 class="h-5 w-5 animate-spin" /></div>
      <div v-else-if="!cases.length" class="grid place-items-center gap-2 py-20 text-center text-muted-foreground">
        <Package class="h-8 w-8 opacity-40" />
        <div>No cases here yet.</div>
        <div class="text-f13">This backend doesn't serve case openings — it needs the version with /api/cases.</div>
      </div>
      <div v-else-if="!shown.length" class="grid place-items-center gap-2 py-20 text-center text-muted-foreground">
        <Search class="h-8 w-8 opacity-40" />
        <div>No case matches “{{ q }}”.</div>
      </div>
      <div v-else class="animate-grid-in gap-3" :style="gridStyle">
        <button
          v-for="(c, i) in shown"
          :key="c.id"
          data-role="case-tile"
          class="group relative flex h-full flex-col overflow-hidden rounded-lg border border-border bg-card px-2.5 py-2.5 text-left transition-colors hover:border-muted-foreground/40"
          :class="i < 60 ? 'animate-cell-in' : ''"
          :style="{ '--i': i, borderBottom: `3px solid ${c.special ? '#e4ae39' : c.rarity}` }"
          :title="c.name"
          @click="emit('select', c.id)"
        >
          <span class="pointer-events-none absolute inset-0" :style="glowStyle(c.special ? '#e4ae39' : c.rarity, 0.16)"></span>
          <span class="relative z-[2] truncate text-f9 uppercase tracking-cs1 text-muted-foreground/70">{{ kindOf(c) }}</span>
          <div :class="CARD_ART">
            <ItemArt :image="c.image" class="max-h-full max-w-full object-contain transition-transform duration-200 ease-out group-hover:scale-105" />
          </div>
          <span class="relative z-[2] truncate text-f13 font-medium text-foreground">{{ c.name }}</span>
          <span class="relative z-[2] flex items-center gap-1.5 text-f10 text-muted-foreground">
            {{ c.count }} items<template v-if="c.special"> · <span style="color: #e4ae39">★</span></template>
          </span>
        </button>
      </div>
    </div>

    <CaseOpening
      v-if="open"
      :key="open.id"
      :summary="open"
      :compact="compact"
      @close="emit('select', null)"
      @opened="(inst) => emit('opened', inst)"
      @discard="(inst) => emit('discard', inst)"
      @notify="(m, k) => emit('notify', m, k)"
    />
  </div>
</template>
