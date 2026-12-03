import { useCallback, useState } from 'react';

const draftKey = (id: string) => `chrona.chat.draft.${id}`;
const storedDraft = (id: string) => sessionStorage.getItem(draftKey(id));

export function useDraftStorage(id: string, saved?: string) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const editDraft = useCallback((target: string, text: string) => {
    if (text || target) sessionStorage.setItem(draftKey(target), text);
    else sessionStorage.removeItem(draftKey(target));
    setDrafts(previous => ({ ...previous, [target]: text }));
  }, []);
  function deleteDraft(id: string) {
    sessionStorage.removeItem(draftKey(id));
    setDrafts(previous => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }
  return { draft: drafts[id] ?? storedDraft(id) ?? saved ?? '', editDraft, deleteDraft, storedDraft };
}
