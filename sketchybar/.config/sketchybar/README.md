# SketchyBar

A floating-island bar modeled on [Serpantinum](https://github.com/ilyamiro/serpantinum),
adapted to a notched MacBook and AeroSpace. It uses the Catppuccin Mocha palette (mauve accent)
shared with kitty, tmux, lazygit, Neovim, JankyBorders, and pi.

```
[] [] [1 2 [3  ] 4 … 0]      [♪ title ⏮ ▶ ⏭] ▐ notch ▌ ☀ 24°C      [ EN  ↕ 4.4 KBps/1.2 KBps  On  Audio  80  06:05:42 AM / Monday, November 30]
```

## Layout

| File | What it draws |
| --- | --- |
| `theme.lua` | Colors, fonts, sizes, and icons. Edit this to restyle the bar. |
| `bar.lua` | Transparent bar and item defaults. `notch_width` reserves the notch. |
| `items/init.lua` | Groups items into islands and sets their order. |
| `items/ui.lua` | Shared builders: `spacer`, `island`, `icon_button`, `hover`, `shorten`, `text_width`. |
| `items/launcher.lua` | Search (opens Raycast) and bell (opens Notification Center) buttons, one island each. |
| `items/workspaces.lua` | AeroSpace workspaces 1–10 as numbers. The focused one animates open into an accent outline with the real macOS icon of each app on it (`app.<bundle-id>`, max 5). Icons are ordered left to right by window center, the order `focus left/right` walks; all but the focused app are dimmed. Occupied ones are filled, empty ones are dimmed. The AeroSpace move/join/layout bindings send `aerospace_layout_change` so the order follows window moves. |
| `items/media.lua` | Now playing through `media-control`, left of the notch: cover, title, time, and controls. |
| `items/weather.lua` | Weather from wttr.in, right of the notch. Refreshes every 30 minutes. |
| `items/status.lua` | CPU and RAM use (every 4 s; click for Activity Monitor), Wi-Fi with upload/download rates (from `netstat`, every 2 s), Bluetooth, volume (scroll to change), and battery pills. |
| `items/clock.lua` | Time over date, at the far right of the status island. |
| `helpers/barguard.swift` | Background helper, started by `helpers/barguard.lua` on every load. It pushes any window whose top edge is above the bar plus `size.window_gap` down to that line. AeroSpace gaps only cover tiled windows, so without it floating windows (Finder, Preview) end up against the bar. Rebuilt into `~/.local/share/sketchybar/` when the source changes. |
| `helpers/winx.swift` | Prints each on-screen window's id and center x for the workspace icon order. Needs no permissions. |
| `helpers/build.lua` | Compiles `helpers/<name>.swift` into `~/.local/share/sketchybar/` when the source changes. |

## Notes

- Items with position `q` (left of the notch) or `right` are laid out right to left.
  Add them in reverse on-screen order.
- Shell commands passed to `sbar.exec` must not break a line before `|`: the newline
  ends the command and the pipe never runs.
- Some audio outputs (USB interfaces such as the Scarlett 2i2) have no software volume.
  The volume pill shows the device name for them.
- The bell clicks the menu-bar clock through System Events, so SketchyBar needs
  Accessibility permission.
- AeroSpace sends `aerospace_workspace_change` from `exec-on-workspace-change` in
  `~/.aerospace.toml`.
- The Wi-Fi item shows rates for the default-route interface instead of the SSID,
  which macOS redacts from scripts. The icon turns grey when offline.
- barguard needs its own Accessibility permission. Rebuilding it changes its signature,
  so the permission has to be granted again after the Swift file is edited.
- Dependencies: `sketchybar`, `media-control`, `jq`, `imagemagick`, Raycast, and
  JetBrainsMono Nerd Font, and Xcode command-line tools (`swiftc`).
