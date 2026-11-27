// Pure ordering logic for drag-to-reorder of request items.
//
// `items` is the viewed period's FULL ordered list (every category). Dragging
// happens inside one category, so only that category's items change places;
// they swap among the slots they already occupy, which leaves every other
// category exactly where it was. Positions are then renumbered 0..n-1 so ties
// or gaps in the stored `sort` values (e.g. after deletes) can't scramble the
// result on reload.
//
// toIndex is the dragged item's final index WITHIN its category.
// Returns { order, updates }: the new full order, plus only the rows whose
// `sort` actually changed ([{ id, sort }]) so the caller writes the minimum.
export function computeReorder(items, category, fromId, toIndex) {
  const slots = [];
  const group = [];
  items.forEach((it, i) => {
    if (it.category === category) { slots.push(i); group.push(it); }
  });
  const from = group.findIndex((it) => it.id === fromId);
  if (from < 0 || group.length < 2) return { order: items, updates: [] };

  const to = Math.max(0, Math.min(group.length - 1, toIndex));
  const next = group.slice();
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);

  const order = items.slice();
  slots.forEach((slot, k) => { order[slot] = next[k]; });

  const updates = [];
  order.forEach((it, i) => { if (it.sort !== i) updates.push({ id: it.id, sort: i }); });
  // Nothing moved and the stored numbers were already tidy.
  if (from === to && updates.length === 0) return { order: items, updates: [] };
  return { order, updates };
}
