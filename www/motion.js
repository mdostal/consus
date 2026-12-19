// Site motion, from the dostal-tools motion kit: the theme toggle's change runs inside themeWipe, so the new
// theme spreads from the button (the click point, or the button's centre from the keyboard). script.js owns
// the toggle and its storage key; it calls this when it exists and otherwise just changes the theme.
// Under prefers-reduced-motion or <html data-motion="reduce"> the kit changes the theme at once.
//
// The kit is 28 KB, so it loads after the page is idle, or sooner when the button is hovered or focused.
// If a click ever beats the load, the theme still changes (without the wipe).
let kit = null;
const load = () => import('./motion-kit.js').then((m) => { kit = m; }, () => {});
const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 1500));
addEventListener('load', () => idle(load));
const toggle = document.getElementById('theme-toggle');
['pointerenter', 'focus', 'touchstart'].forEach((type) => toggle?.addEventListener(type, load, { once: true, passive: true }));

window.consusThemeWipe = (apply, event) => {
  if (!kit) { apply(); load(); return; }
  kit.themeWipe(apply, { from: event });
};
