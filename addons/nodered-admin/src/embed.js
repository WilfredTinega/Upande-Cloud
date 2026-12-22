// Embedded mode: the Upande Cloud dashboard shows this app in a frame
// (?embed=1&theme=light|dark). The dashboard then owns the navigation, the
// sign-in and the theme, so this app shows only the page itself.
const params = new URLSearchParams(window.location.search);
if (params.get('embed') === '1') sessionStorage.setItem('nra.embed', '1');

export const embedded = window.parent !== window && sessionStorage.getItem('nra.embed') === '1';

export function applyTheme(theme) {
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
}

export function postToParent(message) {
  if (embedded) window.parent.postMessage(message, '*');
}

if (embedded) {
  document.documentElement.dataset.embed = '1';
  applyTheme(params.get('theme'));
  // Only the embedding page may steer the frame: which page, which theme.
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || !e.data || typeof e.data !== 'object') return;
    if (e.data.type === 'nra:navigate' && typeof e.data.page === 'string') {
      const target = `#/${e.data.page.replace(/[^a-z-]/g, '')}`;
      if (window.location.hash !== target) window.location.hash = target;
    }
    if (e.data.type === 'nra:theme') applyTheme(e.data.theme);
  });
}
