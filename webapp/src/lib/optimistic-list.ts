/**
 * Undo one optimistic edit to a cached list, and only that one.
 *
 * The shopping list changes an item the moment it is ticked, changed or
 * deleted, before the request has answered. When the request fails, the item
 * has to go back to what it was — but the rest of the list may have moved on
 * meanwhile (another edit that succeeded, a live update), so the list is not
 * restored wholesale: the one item is put back as `before` had it, in its old
 * place if it was removed.
 *
 * Returns `current` itself when there is nothing to put back.
 */
export function rollbackItem<T extends { id: string }>(
  current: T[] | undefined,
  before: T[] | undefined,
  id: string,
): T[] | undefined {
  if (!current || !before) return current;
  const index = before.findIndex((item) => item.id === id);
  if (index === -1) return current;
  const previous = before[index];

  if (current.some((item) => item.id === id)) {
    return current.map((item) => (item.id === id ? previous : item));
  }
  // Removed: back where it was, counted by the neighbours that are still here.
  const at = before.slice(0, index).filter((item) => current.some((c) => c.id === item.id)).length;
  return [...current.slice(0, at), previous, ...current.slice(at)];
}
