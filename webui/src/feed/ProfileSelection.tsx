import { useEffect, useState, type MouseEvent } from "react";
import { BinIcon, moveToTrash } from "../trash";
import { CloseIcon } from "./icons";
import { type PostList, toast, useObservable } from "./store";

type Selection = {
  keys: Set<string>;
  anchor?: string;
  // Repeated Shift-clicks adjust the same range, preserving earlier individual picks.
  base?: Set<string>;
};

function pick(list: PostList, previous: Selection | null, index: number, shift: boolean): Selection {
  const key = list.items[index].key;
  if (shift && previous?.anchor) {
    const start = list.items.findIndex(item => item.key === previous.anchor);
    if (start >= 0) {
      const keys = new Set(previous.base);
      for (let i = Math.min(start, index); i <= Math.max(start, index); i++) {
        keys.add(list.items[i].key);
      }
      return { ...previous, keys };
    }
  }
  const keys = new Set(previous?.keys);
  if (!keys.delete(key)) keys.add(key);
  return { keys, anchor: key, base: keys };
}

export function useProfileSelection(list: PostList, account: string, visible: boolean) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setSelection(null), [list, visible]);

  function selectLoaded() {
    setSelection({ keys: new Set(list.items.map(item => item.key)) });
  }

  useEffect(() => {
    if (!visible || !selection) return;
    function onKey(event: KeyboardEvent) {
      if (document.querySelector("dialog[open]") || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (!busy) setSelection(null);
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
        event.preventDefault();
        if (!busy) selectLoaded();
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [visible, selection, busy, list]);

  function handleTile(event: MouseEvent<HTMLButtonElement>, index: number) {
    if (!selection && !event.ctrlKey && !event.metaKey && !event.shiftKey) return false;
    event.preventDefault();
    const shift = event.shiftKey;
    if (!busy) setSelection(current => pick(list, current, index, shift));
    return true;
  }

  async function discard() {
    if (busy || !selection?.keys.size) return;
    const posts = [...selection.keys];
    if (posts.length > 10_000) {
      toast("每次最多可移入 10,000 件作品，请减少选择");
      return;
    }
    setBusy(true);
    try {
      if (await moveToTrash({ account, posts }, { confirm: true })) setSelection(null);
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : "移入回收站失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  return {
    keys: selection?.keys, busy, handleTile, discard, selectLoaded,
    clear: () => setSelection({ keys: new Set() }),
    cancel: () => setSelection(null),
  };
}

export type ProfileSelection = ReturnType<typeof useProfileSelection>;

export function SelectionHeader({ selection, list }: { selection: ProfileSelection; list: PostList }) {
  useObservable(list);
  const count = selection.keys?.size ?? 0;
  const all = count > 0 && count === list.items.length;
  return (
    <header className="fa-view-head fa-selection-head">
      <button type="button" className="fa-icon-btn" aria-label="取消多选" title="取消多选 (Esc)"
        disabled={selection.busy} onClick={selection.cancel}>
        <CloseIcon size={21} />
      </button>
      <strong role="status">已选 {count} 件</strong>
      <span className="fa-selection-hint">按住 Shift 点击可连续选择</span>
      <button type="button" className="fa-selection-all" disabled={selection.busy || !list.items.length}
        onClick={all ? selection.clear : selection.selectLoaded}>
        {all ? "清空选择" : list.hasMore ? "全选已加载" : "全选"}
      </button>
      <button type="button" className="fa-selection-trash" aria-label="移入回收站"
        disabled={selection.busy || !count} onClick={() => void selection.discard()}>
        <BinIcon /><span>{selection.busy ? "处理中…" : "移入回收站"}</span>
      </button>
    </header>
  );
}
