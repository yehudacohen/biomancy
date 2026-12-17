# Biomancy brand kit

[Open the visual guide](index.html) after extracting the archive. All assets work offline.

## Selecting artwork

Use the folder named for the background. Both themes contain transparent SVG masters and PNG exports at the widths in their filenames. The dark artwork uses a pale contour around the character. The monochrome SVGs use a luminance mask for transparent cutouts. Use them as external images to avoid duplicate IDs when embedding multiple copies.

| Asset | Use | Suggested minimum display width |
| --- | --- | --- |
| logo | Documentation, project headers | 240 px |
| stacked | Square layouts, title cards | 160 px |
| wordmark | Narrow headers where the mascot appears elsewhere | 96 px |
| mascot | Profiles, illustrations, stickers | 64 px |
| web/icon.svg | Compact navigation and favicons | 16 px |

Allow a quarter of the character's height as clear space on each side. For a standalone wordmark, use half the height of the lowercase o. Preserve the gap at the tail tip. Use the artwork at its original aspect ratio. Keep backgrounds simple.

## Web

Copy the relevant paths into your static assets directory. This example assumes the kit is served under /brand. Use your site's own theme selector if the visitor can override system preferences.

```html
<link rel="icon" href="/brand/light/web/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="icon" href="/brand/web/favicon.svg" type="image/svg+xml" sizes="any">
<link rel="apple-touch-icon" href="/brand/light/web/apple-touch-icon-180.png">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="/brand/dark/color/biomancy-logo-dark.svg">
  <img src="/brand/light/color/biomancy-logo-light.svg" width="432" height="140" alt="Biomancy">
</picture>
```

Give decorative images empty alt text when the name is already present. For an icon-only home link use “Biomancy home”. The shared SVG favicon adapts to browser theme. Set data-theme="dark" on a container for the dark CSS tokens.

## Social and editorial use

Use the square avatar for circular profile crops, the 1200 × 630 card for link previews and the wide banner for 3:1 headers. These PNGs include a background. The palette is sRGB.

Write **Biomancy** in prose and **biomancy** in package names and commands. Use the supplied lowercase lettering as artwork. Use a friendly bold serif for editorial headings, system sans for body copy and monospace for code. The mascot is an axolotl wizard. The floating tip represents replacing a single part while everything else keeps running.

Keep the humor in illustrations and examples. In diagnostics, say which update failed, which version is still running and what the developer can do next.
