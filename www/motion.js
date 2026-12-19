// Site motion, from the dostal-tools motion kit: the theme toggle's change runs inside themeWipe, so the new
// theme spreads from the button (the click point, or the button's centre from the keyboard). script.js owns
// the toggle and its storage key; it calls this when it exists and otherwise just changes the theme.
// Under prefers-reduced-motion or <html data-motion="reduce"> the kit changes the theme at once.
import { themeWipe } from './motion-kit.js';

window.consusThemeWipe = (apply, event) => themeWipe(apply, { from: event });
