import { useMemo } from 'react';

export function useTextFilter<T>(items: T[], filterText: string, searchableFields: (item: T) => Array<string | undefined>): T[] {
  return useMemo(() => {
    const query = filterText.trim().toLowerCase();
    if (!query) return items;
    return items.filter(item => searchableFields(item).some(field => field?.toLowerCase().includes(query)));
  }, [items, filterText, searchableFields]);
}
