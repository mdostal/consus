# Command palette and shortcuts

Press `⌘K` (or `Ctrl+K`) anywhere to open the command palette. Every shortcut below also has an entry in the palette, so nothing is keyboard-only.

## What the palette does

The palette lists the actions available for the diagrams currently on screen, and filters as you type:

- **Focus** a diagram (the epic cascade or the architecture diagram);
- **Show or hide** its Mermaid source;
- **Fire** its pending changes to the harness.

The list is built from the diagrams that are actually mounted, never a static list. An action that does not apply right now is shown disabled rather than missing. Skin and theme live in the masthead's display menu: see [Skins](../visual/skins.md) and [Themes](../visual/themes.md).

## Single-key shortcuts

| Key | Does |
|---|---|
| `1` | Focus the epic cascade diagram |
| `2` | Focus the architecture diagram |
| `s` | Show or hide the focused diagram's source |
| `f` | Fire the focused diagram's pending changes to the harness |

Single-key shortcuts never fire while you are typing in an input, a textarea, a select or an editable element, so ordinary typing is never hijacked.

## Accessibility

Focus is always visible, the tab order follows the page, and the survey, attachment, comment and answer-shape screens are covered by axe and keyboard checks. Motion respects `prefers-reduced-motion`.
