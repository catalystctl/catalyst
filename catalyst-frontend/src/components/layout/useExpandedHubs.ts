import { useState } from 'react';

const KEY = 'catalyst:nav-expanded-hubs';

function read(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/** Hubs the user expanded in the sidebar; persisted per browser. */
export function useExpandedHubs() {
  const [ids, setIds] = useState<string[]>(read);
  const toggle = (id: string) =>
    setIds((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      try {
        localStorage.setItem(KEY, JSON.stringify(next));
      } catch {
        // Storage blocked (private mode): keep the in-memory state only.
      }
      return next;
    });
  return { isExpanded: (id: string) => ids.includes(id), toggle };
}
