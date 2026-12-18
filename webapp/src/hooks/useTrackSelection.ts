import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface SelectionModifiers {
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
}

export interface TrackSelection {
  readonly selectedIds: ReadonlySet<string>;
  readonly selectedCount: number;
  readonly allSelected: boolean;
  select(index: number, modifiers?: SelectionModifiers): void;
  selectAll(): void;
  clear(): void;
}

/** IDs represent list occurrences, not songs: duplicates are independently editable. */
export function selectTrackRange(
  ids: readonly string[], previous: ReadonlySet<string>, anchor: string | null,
  index: number, modifiers: SelectionModifiers = {},
): { selectedIds: Set<string>; anchor: string | null } {
  if (!Number.isInteger(index) || index < 0 || index >= ids.length) {
    throw new RangeError("Selection index is outside the track list.");
  }
  const id = ids[index];
  const toggle = modifiers.ctrlKey || modifiers.metaKey;
  const next = new Set<string>(toggle ? previous : []);
  if (modifiers.shiftKey) {
    const anchorIndex = anchor === null ? index : ids.indexOf(anchor);
    const start = anchorIndex < 0 ? index : anchorIndex;
    for (let offset = Math.min(start, index); offset <= Math.max(start, index); offset++) next.add(ids[offset]);
    return { selectedIds: next, anchor: anchorIndex < 0 || anchor === null ? id : anchor };
  }
  if (toggle && next.has(id)) next.delete(id);
  else next.add(id);
  return { selectedIds: next, anchor: id };
}

const EMPTY_SELECTION: ReadonlySet<string> = new Set<string>();
const MAX_LAZY_SHIFT_RANGE = 5_000;

export interface LazyTrackSelection extends TrackSelection {
  getSelectedIndices(limit?: number): number[];
  firstSelectedIndex(preferred?: number): number;
}

function createExcludeSetView(
  itemCount: number,
  excludedKeys: ReadonlySet<string>,
  keyAt: (index: number) => string,
): ReadonlySet<string> {
  const size = Math.max(0, itemCount - excludedKeys.size);
  function* valueIter(): IterableIterator<string> {
    for (let i = 0; i < itemCount; i += 1) {
      const key = keyAt(i);
      if (!excludedKeys.has(key)) yield key;
    }
  }
  function* entryIter(): IterableIterator<[string, string]> {
    for (let i = 0; i < itemCount; i += 1) {
      const key = keyAt(i);
      if (!excludedKeys.has(key)) yield [key, key];
    }
  }
  const view = {
    get size() { return size; },
    has(value: string) {
      if (size <= 0) return false;
      return !excludedKeys.has(value);
    },
    forEach(callbackfn: (value: string, value2: string, set: ReadonlySet<string>) => void, thisArg?: unknown) {
      for (let i = 0; i < itemCount; i += 1) {
        const key = keyAt(i);
        if (!excludedKeys.has(key)) callbackfn.call(thisArg, key, key, view as unknown as ReadonlySet<string>);
      }
    },
    entries: entryIter,
    keys: valueIter,
    values: valueIter,
    [Symbol.iterator]: valueIter,
  };
  return view as unknown as ReadonlySet<string>;
}

/** O(1)-mount selection store for large paged/virtualized collections (up to 1M+ items). */
export function useLazyTrackSelection(
  itemCount: number,
  keyAt: (index: number) => string,
  dataKey?: unknown,
  enabled = true,
): LazyTrackSelection {
  const [state, setState] = useState<{
    mode: "include" | "exclude";
    indices: ReadonlySet<number>;
    anchor: number | null;
    key: unknown;
  }>(() => ({ mode: "include", indices: new Set<number>(), anchor: null, key: dataKey }));

  const effectiveMode = enabled && state.key === dataKey ? state.mode : "include";
  const effectiveIndices = useMemo(() => {
    if (!enabled || state.key !== dataKey || state.indices.size === 0) return new Set<number>();
    let pruned = false;
    state.indices.forEach((index) => {
      if (index < 0 || index >= itemCount) pruned = true;
    });
    if (!pruned) return state.indices;
    const next = new Set<number>();
    state.indices.forEach((index) => {
      if (index >= 0 && index < itemCount) next.add(index);
    });
    return next;
  }, [dataKey, enabled, itemCount, state.indices, state.key]);

  const effectiveAnchor = enabled && state.key === dataKey && state.anchor !== null && state.anchor < itemCount
    ? state.anchor
    : null;

  const selectedCount = !enabled || itemCount <= 0
    ? 0
    : effectiveMode === "include"
      ? effectiveIndices.size
      : Math.max(0, itemCount - effectiveIndices.size);

  const selectedIds = useMemo<ReadonlySet<string>>(() => {
    if (!enabled || selectedCount === 0) return EMPTY_SELECTION;
    if (effectiveMode === "include") {
      const set = new Set<string>();
      effectiveIndices.forEach((index) => set.add(keyAt(index)));
      return set;
    }
    const excludedKeys = new Set<string>();
    effectiveIndices.forEach((index) => excludedKeys.add(keyAt(index)));
    return createExcludeSetView(itemCount, excludedKeys, keyAt);
  }, [effectiveIndices, effectiveMode, enabled, itemCount, keyAt, selectedCount]);

  const live = useRef({
    itemCount,
    mode: effectiveMode,
    indices: effectiveIndices,
    anchor: effectiveAnchor,
    key: dataKey,
  });
  live.current = {
    itemCount,
    mode: effectiveMode,
    indices: effectiveIndices,
    anchor: effectiveAnchor,
    key: dataKey,
  };

  useEffect(() => {
    if (!enabled) return;
    if (state.key !== dataKey || state.indices.size !== effectiveIndices.size) {
      setState({
        mode: effectiveMode,
        indices: effectiveIndices,
        anchor: effectiveAnchor,
        key: dataKey,
      });
    }
  }, [dataKey, effectiveAnchor, effectiveIndices, effectiveMode, enabled, state.indices.size, state.key]);

  const commit = useCallback((next: { mode: "include" | "exclude"; indices: Set<number>; anchor: number | null }) => {
    const current = live.current;
    live.current = { ...current, ...next };
    setState({ ...next, key: current.key });
  }, []);

  const select = useCallback((index: number, modifiers: SelectionModifiers = {}) => {
    const current = live.current;
    if (!Number.isInteger(index) || index < 0 || index >= current.itemCount) {
      throw new RangeError("Selection index is outside the track list.");
    }
    const toggle = modifiers.ctrlKey || modifiers.metaKey;
    if (modifiers.shiftKey) {
      const start = current.anchor ?? index;
      const low = Math.min(start, index);
      const high = Math.max(start, index);
      if (current.mode === "exclude" && toggle) {
        const next = new Set(current.indices);
        const cappedHigh = Math.min(high, low + MAX_LAZY_SHIFT_RANGE);
        for (let offset = low; offset <= cappedHigh; offset += 1) next.delete(offset);
        commit({ mode: "exclude", indices: next, anchor: current.anchor ?? index });
        return;
      }
      const next = new Set<number>(toggle && current.mode === "include" ? current.indices : []);
      const cappedHigh = Math.min(high, low + MAX_LAZY_SHIFT_RANGE);
      for (let offset = low; offset <= cappedHigh; offset += 1) next.add(offset);
      commit({ mode: "include", indices: next, anchor: current.anchor ?? index });
      return;
    }
    if (toggle) {
      if (current.mode === "exclude") {
        const next = new Set(current.indices);
        if (next.has(index)) next.delete(index);
        else next.add(index);
        commit({ mode: "exclude", indices: next, anchor: index });
      } else {
        const next = new Set(current.indices);
        if (next.has(index)) next.delete(index);
        else next.add(index);
        commit({ mode: "include", indices: next, anchor: index });
      }
      return;
    }
    commit({ mode: "include", indices: new Set([index]), anchor: index });
  }, [commit]);

  const selectAll = useCallback(() => {
    const current = live.current;
    if (current.itemCount <= 0) {
      commit({ mode: "include", indices: new Set(), anchor: null });
      return;
    }
    commit({ mode: "exclude", indices: new Set(), anchor: 0 });
  }, [commit]);

  const clear = useCallback(() => {
    commit({ mode: "include", indices: new Set(), anchor: null });
  }, [commit]);

  const getSelectedIndices = useCallback((limit?: number) => {
    const current = live.current;
    if (current.mode === "include") {
      const sorted = [...current.indices].sort((a, b) => a - b);
      return limit !== undefined ? sorted.slice(0, limit) : sorted;
    }
    const max = limit !== undefined ? Math.min(current.itemCount, limit) : current.itemCount;
    const out: number[] = [];
    for (let i = 0; i < current.itemCount && out.length < max; i += 1) {
      if (!current.indices.has(i)) out.push(i);
    }
    return out;
  }, []);

  const firstSelectedIndex = useCallback((preferred?: number) => {
    const current = live.current;
    if (current.itemCount <= 0) return -1;
    if (current.mode === "include") {
      if (current.indices.size === 0) return -1;
      if (preferred !== undefined && current.indices.has(preferred)) return preferred;
      let min = Infinity;
      current.indices.forEach((index) => { if (index < min) min = index; });
      return Number.isFinite(min) ? min : -1;
    }
    if (current.indices.size >= current.itemCount) return -1;
    if (preferred !== undefined && preferred >= 0 && preferred < current.itemCount && !current.indices.has(preferred)) {
      return preferred;
    }
    for (let i = 0; i < current.itemCount; i += 1) {
      if (!current.indices.has(i)) return i;
    }
    return -1;
  }, []);

  return {
    selectedIds,
    selectedCount,
    allSelected: itemCount > 0 && selectedCount === itemCount,
    select,
    selectAll,
    clear,
    getSelectedIndices,
    firstSelectedIndex,
  };
}

export function useTrackSelection(ids: readonly string[], dataKey?: unknown): TrackSelection {
  const valid = useMemo(() => new Set(ids), [ids]);
  const [state, setState] = useState<{
    selectedIds: ReadonlySet<string>;
    anchor: string | null;
    key: unknown;
    valid: ReadonlySet<string>;
  }>(() => ({ selectedIds: EMPTY_SELECTION, anchor: null, key: dataKey, valid }));

  const selectedIds = useMemo(() => {
    if (state.key !== dataKey || state.selectedIds.size === 0) return EMPTY_SELECTION;
    if (state.valid === valid || state.selectedIds === valid) return state.selectedIds;
    const pruned = new Set<string>();
    state.selectedIds.forEach((id) => {
      if (valid.has(id)) pruned.add(id);
    });
    return pruned.size === state.selectedIds.size ? state.selectedIds : pruned;
  }, [state, valid, dataKey]);

  const live = useRef<{
    ids: readonly string[];
    valid: ReadonlySet<string>;
    selectedIds: ReadonlySet<string>;
    anchor: string | null;
    key: unknown;
  }>({
    ids,
    valid,
    selectedIds,
    anchor: state.key === dataKey ? state.anchor : null,
    key: dataKey,
  });
  live.current = {
    ids,
    valid,
    selectedIds,
    anchor: state.key === dataKey ? state.anchor : null,
    key: dataKey,
  };

  useEffect(() => {
    if (state.key !== dataKey || state.selectedIds.size !== selectedIds.size) {
      setState({
        selectedIds,
        anchor: live.current.anchor,
        key: dataKey,
        valid: live.current.valid,
      });
    }
  }, [dataKey, selectedIds, state]);

  const commit = useCallback((next: { selectedIds: ReadonlySet<string>; anchor: string | null }) => {
    const current = live.current;
    live.current = { ...current, ...next };
    setState({ ...next, key: current.key, valid: current.valid });
  }, []);

  const select = useCallback((index: number, modifiers?: SelectionModifiers) => {
    const current = live.current;
    commit(selectTrackRange(current.ids, current.selectedIds, current.anchor, index, modifiers));
  }, [commit]);

  const selectAll = useCallback(() => {
    const current = live.current;
    commit({ selectedIds: current.valid, anchor: current.ids[0] ?? null });
  }, [commit]);

  const clear = useCallback(() => commit({ selectedIds: EMPTY_SELECTION, anchor: null }), [commit]);

  return {
    selectedIds,
    selectedCount: selectedIds.size,
    allSelected: ids.length > 0 && selectedIds.size === ids.length,
    select,
    selectAll,
    clear,
  };
}
