export const nativeProjectBoardCss = `
#mirror-project-rail-entry{appearance:none;display:grid;place-items:center;flex:none;width:32px;height:32px;min-height:32px;margin:2px auto;padding:0;border:0;border-radius:9px;background:transparent;color:var(--text-primary,#272727);cursor:pointer}
#mirror-project-rail-entry:hover,#mirror-project-rail-entry[aria-expanded=true]{background:var(--surface-hover,rgba(127,127,127,.16))}
#mirror-project-rail-entry:focus-visible,#mirror-native-board-close:focus-visible{outline:2px solid #457456;outline-offset:2px}
.mirror-project-rail-icon{display:grid;grid-template-columns:repeat(2,6px);grid-template-rows:repeat(2,6px);gap:2px;width:18px;height:18px;padding:1px;align-content:center;justify-content:center}
.mirror-project-rail-icon i{display:block;border:1.3px solid currentColor;border-radius:1.5px}
.mirror-project-rail-icon i:last-child{background:currentColor}
.mirror-native-board-position{position:relative!important}
#mirror-native-board{position:absolute;z-index:45;inset:0;display:grid;grid-template-rows:36px minmax(0,1fr);min-width:0;min-height:0;background:var(--main-surface-primary,#fafafa);color:var(--text-primary,#222)}
#mirror-native-board[hidden]{display:none!important}
#mirror-native-board .mirror-native-board-toolbar{display:flex;align-items:center;justify-content:flex-end;padding-inline:14px;border-bottom:1px solid var(--border-light,#e4e4e4)}
#mirror-native-board-close{background:transparent;color:inherit;border:0;font:inherit;font-size:13px;padding:5px 8px;border-radius:6px;cursor:pointer}
#mirror-native-board-close:hover{background:var(--surface-hover,rgba(127,127,127,.13))}
#mirror-native-board iframe{border:0;width:100%;height:100%;min-height:0;background:transparent;display:block}
`;

export const nativeProjectBoardJs = String.raw`
(() => {
  if (window.__mirrorNativeProjectBoard) return;
  window.__mirrorNativeProjectBoard = true;
  const railSelector = '#app-shell-sidebar nav[data-app-navigation-rail] > div[data-appearance]';
  const centerSelector = 'main[data-app-shell-main-surface] [data-app-shell-main-content-layout]';
  const entry = document.createElement('button');
  entry.id = 'mirror-project-rail-entry';
  entry.type = 'button';
  entry.title = '项目进度';
  entry.setAttribute('aria-label', '项目进度');
  entry.setAttribute('aria-controls', 'mirror-native-board');
  entry.setAttribute('aria-expanded', 'false');
  const icon = document.createElement('span');
  icon.className = 'mirror-project-rail-icon';
  icon.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 4; i++) icon.append(document.createElement('i'));
  entry.append(icon);

  let center = null;
  let panel = null;
  let frame = null;
  let open = false;
  let pending = false;
  const suppressed = new Map();

  function makePanel() {
    const section = document.createElement('section');
    section.id = 'mirror-native-board';
    section.setAttribute('aria-label', '项目进度');
    const toolbar = document.createElement('div');
    toolbar.className = 'mirror-native-board-toolbar';
    const back = document.createElement('button');
    back.type = 'button';
    back.id = 'mirror-native-board-close';
    back.textContent = '返回 ChatGPT';
    back.addEventListener('click', () => closeBoard(true));
    toolbar.append(back);
    frame = document.createElement('iframe');
    frame.title = '项目进度';
    frame.src = '/mirror/project-board?embedded=1';
    section.append(toolbar, frame);
    return section;
  }

  function clearSuppressed() {
    for (const [child, original] of suppressed) {
      if (!original.inert) child.removeAttribute('inert');
      if (original.aria === null) child.removeAttribute('aria-hidden');
      else child.setAttribute('aria-hidden', original.aria);
    }
    suppressed.clear();
  }

  function render() {
    const rail = document.querySelector(railSelector) ?? document.querySelector('#stage-sidebar-tiny-bar nav');
    if (rail && entry.parentElement !== rail) {
      const apps = Array.from(rail.querySelectorAll(':scope > [data-sidebar-destination]')).find((node) =>
        /^(builtin:customize|plugins?|apps?)$/i.test(node.getAttribute('data-sidebar-destination') || '') ||
        /^(plugins?|apps?|应用|插件)$/i.test(node.getAttribute('aria-label') || ''));
      if (apps) apps.after(entry);
      else rail.append(entry);
    }
    if (!open) return;
    const next = document.querySelector(centerSelector) ?? document.querySelector('main#main, main');
    if (!next) return;
    if (next !== center) {
      clearSuppressed();
      center?.classList.remove('mirror-native-board-position');
      center = next;
      if (getComputedStyle(center).position === 'static') center.classList.add('mirror-native-board-position');
    }
    panel ??= makePanel();
    if (panel.parentElement !== center) center.append(panel);
    panel.hidden = false;
    for (const sibling of center.children) {
      if (sibling === panel || suppressed.has(sibling)) continue;
      suppressed.set(sibling, { inert: sibling.hasAttribute('inert'), aria: sibling.getAttribute('aria-hidden') });
      sibling.setAttribute('inert', '');
      sibling.setAttribute('aria-hidden', 'true');
    }
  }

  function scheduleRender() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; render(); });
  }

  function showBoard() {
    open = true;
    entry.setAttribute('aria-expanded', 'true');
    render();
    panel?.querySelector('button')?.focus();
  }

  function closeBoard(restoreFocus) {
    if (!open) return;
    open = false;
    clearSuppressed();
    if (panel) panel.hidden = true;
    entry.setAttribute('aria-expanded', 'false');
    if (restoreFocus && entry.isConnected) entry.focus();
  }

  entry.addEventListener('click', () => { if (open) closeBoard(true); else showBoard(); });
  window.addEventListener('mirror:show-project-board', () => { if (!open) showBoard(); });
  window.addEventListener('popstate', () => closeBoard(false));
  document.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element) || entry.contains(target)) return;
    if (target.closest('#app-shell-sidebar') && target.closest('a[href],button[data-sidebar-destination]')) closeBoard(false);
  }, true);
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeBoard(true); });
  window.addEventListener('message', (event) => {
    if (event.origin === location.origin && event.source === frame?.contentWindow && event.data?.type === 'mirror:close-project-board') closeBoard(true);
  });
  new MutationObserver(scheduleRender).observe(document.documentElement, { subtree: true, childList: true });
  render();
})();
`;
