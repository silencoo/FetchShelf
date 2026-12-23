import { moveToTrash } from "../trash";
import { refs } from "./dom-refs.js";
import { state } from "./state.js";

function key({platform, url}) {
  return platform + "::" + url;
}

export async function trashAccount(item, done, report) {
  try {
    if (await moveToTrash({account:key(item), entire:true})) {
      await done();
      report("账号已移入回收站，可在回收站恢复");
    }
  } catch (error) {
    report(error.message);
  }
}

export function bindGalleryTrash({loadAccountGallery, loadAccountBoard, closeAccountGallery, closeAccountGalleryLightbox, setBoardStatus}) {
  const grid = refs.accountGalleryGrid;
  const toggle = document.getElementById("gallery-batch");
  const discard = document.getElementById("gallery-discard");
  const single = document.getElementById("gallery-work-trash");
  const account = document.getElementById("gallery-account-trash");
  const selected = new Set();
  let batch = false;
  function reset(enabled = false) {
    selected.clear();
    batch = enabled;
    toggle.textContent = batch ? "取消多选" : "多选";
    toggle.setAttribute("aria-pressed", String(batch));
    grid.classList.toggle("bin-multiple", batch);
    for (const thumb of grid.querySelectorAll(".account-gallery-thumb")) {
      thumb.removeAttribute("aria-pressed");
      if (batch) thumb.setAttribute("aria-pressed", "false");
    }
    discard.hidden = !batch;
    discard.disabled = true;
    discard.textContent = "移入回收站";
  }
  new MutationObserver(() => reset()).observe(grid, {childList:true});
  toggle.onclick = () => reset(!batch);
  grid.addEventListener("click", event => {
    const thumb = event.target.closest(".account-gallery-thumb");
    if (!batch || !thumb) return;
    event.stopPropagation();
    const index = Array.from(grid.querySelectorAll(".account-gallery-thumb")).indexOf(thumb);
    const path = state.accountGallery.items[index]?.path;
    if (!path) return;
    if (!selected.delete(path)) selected.add(path);
    thumb.setAttribute("aria-pressed", String(selected.has(path)));
    discard.textContent = "移入回收站 (" + selected.size + ")";
    discard.disabled = !selected.size;
  }, true);
  async function move(paths, button) {
    if (!paths.length) return;
    button.disabled = true;
    try {
      if (!await moveToTrash({account:key(state.accountGallery),paths})) return;
      if (refs.accountGalleryLightbox.open) closeAccountGalleryLightbox();
      await loadAccountGallery();
      await loadAccountBoard(false);
      setBoardStatus("作品已移入回收站");
    } catch(error) {
      window.alert(error.message);
    } finally {
      button.disabled = false;
    }
  }
  discard.onclick = () => move([...selected],discard);
  single.onclick = () => {
    const gallery=state.accountGallery;
    const item=gallery.items[gallery.selectedIndex];
    if(item) void move([item.path],single);
  };
  account.onclick = () => trashAccount(state.accountGallery, async () => {
    closeAccountGallery();
    await loadAccountBoard(false);
  }, message => refs.accountGalleryDialog.open ? window.alert(message) : setBoardStatus(message));
}
