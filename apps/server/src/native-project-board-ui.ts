export const nativeProjectBoardCss = `
#mirror-project-rail-entry{appearance:none;display:grid;place-items:center;flex:none;width:32px;height:32px;min-height:32px;margin:2px auto;padding:0;border:0;border-radius:9px;background:transparent;color:var(--text-primary,#272727);cursor:pointer}
#mirror-project-rail-entry:hover,#mirror-project-rail-entry[aria-expanded=true]{background:var(--surface-hover,rgba(127,127,127,.16))}
#mirror-project-rail-entry:focus-visible{outline:2px solid currentColor;outline-offset:2px}
.mirror-project-rail-icon{display:grid;grid-template-columns:repeat(2,6px);grid-template-rows:repeat(2,6px);gap:2px;width:18px;height:18px;padding:1px;align-content:center;justify-content:center}
.mirror-project-rail-icon i{display:block;border:1.3px solid currentColor;border-radius:1.5px}
.mirror-project-rail-icon i:last-child{background:currentColor}
[data-mirror-project-board-open] :is([data-app-shell-titlebar],[data-app-shell-main-titlebar]){display:none!important}
#mirror-native-board{position:fixed;z-index:45;min-width:0;min-height:0;background:var(--main-surface-primary,#fafafa);color:var(--text-primary,#222)}
#mirror-native-board[hidden]{display:none!important}
#mirror-native-board iframe{border:0;width:100%;height:100%;min-height:0;background:transparent;display:block}
`;

export const nativeProjectBoardJs = String.raw`
(() => {
  if (window.__mirrorNativeProjectBoard) return;
  window.__mirrorNativeProjectBoard = true;
  const railSelector = '#app-shell-sidebar nav[data-app-navigation-rail] > div[data-appearance]';
  const mainSelector = 'main[data-app-shell-main-surface]';
  const overviewPath = '/mirror/project-board?embedded=1';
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
  let main = null;
  let panel = null;
  let frame = null;
  let open = false;
  let pending = false;
  const suppressed = new Map();
  const centerSize = new ResizeObserver(scheduleRender);

  function makePanel() {
    const section = document.createElement('section');
    section.id = 'mirror-native-board';
    section.setAttribute('aria-label', '项目进度');
    frame = document.createElement('iframe');
    frame.title = '项目进度';
    frame.src = overviewPath;
    section.append(frame);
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

  function releaseCenter() {
    clearSuppressed();
    main?.removeAttribute('data-mirror-project-board-open');
    centerSize.disconnect();
    main = null;
    center = null;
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
    const nextMain = document.querySelector(mainSelector) ?? document.querySelector('main#main, main');
    const next = nextMain?.querySelector('[data-app-shell-main-content-layout]') ?? nextMain;
    if (!next) {
      releaseCenter();
      if (panel) panel.hidden = true;
      return;
    }
    if (next !== center || main !== nextMain) {
      releaseCenter();
      main = nextMain;
      center = next;
      main.setAttribute('data-mirror-project-board-open', '');
      centerSize.observe(center);
    }
    // Moving an iframe to a replacement ChatGPT surface reloads its document.
    // Keep the frame attached to the stable page and follow the native surface.
    if (!panel) {
      panel = makePanel();
      document.body.append(panel);
    }
    const { left, top, width, height } = center.getBoundingClientRect();
    Object.assign(panel.style, { left: left + 'px', top: top + 'px', width: width + 'px', height: height + 'px' });
    panel.hidden = width === 0 || height === 0;
    for (const sibling of center.children) {
      if (suppressed.has(sibling)) continue;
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
    frame?.focus();
  }

  function closeBoard(restoreFocus) {
    if (!open) return;
    open = false;
    releaseCenter();
    if (panel) panel.hidden = true;
    entry.setAttribute('aria-expanded', 'false');
    if (restoreFocus && entry.isConnected) entry.focus();
  }

  entry.addEventListener('click', () => {
    if (open && frame?.contentDocument && frame.contentDocument.location.pathname !== '/mirror/project-board') {
      frame.src = overviewPath;
    }
    showBoard();
  });
  window.addEventListener('mirror:show-project-board', () => { if (!open) showBoard(); });
  window.addEventListener('resize', scheduleRender);
  window.addEventListener('scroll', scheduleRender, true);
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
