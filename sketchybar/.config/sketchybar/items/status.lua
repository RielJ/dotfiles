-- Right island: CPU/RAM, Wi-Fi with live up/down rates, Bluetooth, volume, battery.
-- Bluetooth (accent) and volume (lavender) are outlined while on.
local sbar = require("sketchybar")
local theme = require("theme")
local ui = require("items.ui")
local c, f, i = theme.colors, theme.font, theme.icons

local LABEL = { family = f.family, style = "Bold", size = 11.0 }

local function pill(name, fill, fg)
	return sbar.add("item", name, {
		position = "right",
		padding_left = 3,
		padding_right = 3,
		icon = { color = fg, padding_left = 8, padding_right = 6 },
		label = { color = fg, padding_right = 9, font = LABEL },
		background = {
			color = fill,
			border_color = c.transparent,
			border_width = 1,
			height = theme.size.button,
			corner_radius = 7,
		},
	})
end

-- A toggle pill is "on" (outline and text in its color) or "off" (dim, no outline).
local function set_on(item, on, color)
	local fg = on and color or c.overlay0
	item:set({
		icon = { color = fg },
		label = { color = fg },
		background = { color = c.transparent, border_color = on and color or c.transparent },
	})
end

-- Added right-to-left: battery is the rightmost item.
local battery = pill("status.battery", c.button, c.text)
local volume = pill("status.volume", c.transparent, c.lavender)
local bluetooth = pill("status.bluetooth", c.transparent, c.accent)

-- Wi-Fi: icon, arrow, then upload over download. Right-to-left, so the
-- bottom rate goes first, then a zero-width top rate pulled back over it
-- (padding_right = -RATE_W), then the icon item.
-- Width of the longest string rate() returns ("99.9 KBps"), so the island
-- does not jitter as the numbers change.
local RATE_W = ui.text_width("99.9 KBps", f.small.size)
local rate_down = sbar.add("item", "status.wifi.down", {
	position = "right",
	padding_right = 8,
	y_offset = -6,
	label = { string = "", font = f.small, color = c.blue, width = RATE_W, align = "left" },
})
local rate_up = sbar.add("item", "status.wifi.up", {
	position = "right",
	width = 0,
	padding_right = -RATE_W,
	y_offset = 5,
	label = { string = "", font = f.small, color = c.peach, width = RATE_W, align = "left" },
})
local wifi = sbar.add("item", "status.wifi", {
	position = "right",
	padding_left = 6,
	padding_right = 6,
	icon = { string = i.wifi, color = c.green, padding_right = 6 },
	label = { string = i.updown, font = theme.font.icon, color = c.subtext0, padding_right = 4 },
})

-- CPU over RAM, stacked the same way as the Wi-Fi rates.
local SYS_W = ui.text_width("CPU 100%", f.small.size)
-- Gap between the island edge and CPU/RAM. It sits on RAM (the item that
-- takes up space), so CPU's label is shifted right by the same amount.
local SYS_GAP = 8
local ram = sbar.add("item", "status.sys.ram", {
	position = "right",
	padding_left = SYS_GAP,
	padding_right = 4,
	y_offset = -6,
	label = { string = "RAM --", font = f.small, color = c.green, width = SYS_W, align = "left" },
})
local cpu = sbar.add("item", "status.sys.cpu", {
	position = "right",
	width = 0,
	padding_right = -(SYS_W + SYS_GAP + 1),
	y_offset = 5,
	label = {
		string = "CPU --",
		padding_left = SYS_GAP + 1,
		font = f.small,
		color = c.green,
		width = SYS_W + SYS_GAP + 1,
		align = "left",
	},
})

-- Battery ---------------------------------------------------------------
battery:set({ update_freq = 120 })
battery:subscribe({ "routine", "forced", "power_source_change", "system_woke" }, function()
	sbar.exec("pmset -g batt", function(out)
		if type(out) ~= "string" then
			return
		end
		local pct = tonumber(out:match("(%d+)%%"))
		if not pct then
			battery:set({ drawing = false })
			return
		end
		local charging = out:find("AC Power") ~= nil
		local icon = charging and i.charging or i.battery[math.min(6, math.floor(pct / 20) + 1)]
		-- Neutral pill normally; the whole pill turns yellow/red when low.
		local fill, icon_fg, text_fg = c.button, charging and c.green or c.text, c.text
		if not charging and pct <= 20 then
			fill, icon_fg, text_fg = c.red, c.on_accent, c.on_accent
		elseif not charging and pct <= 35 then
			fill, icon_fg, text_fg = c.yellow, c.on_accent, c.on_accent
		end
		battery:set({
			drawing = true,
			icon = { string = icon, color = icon_fg },
			label = { string = pct .. "%", color = text_fg },
			background = { color = fill },
		})
	end)
end)
battery:subscribe("mouse.clicked", function()
	sbar.exec("open 'x-apple.systempreferences:com.apple.Battery-Settings.extension'")
end)

-- Volume ----------------------------------------------------------------
-- Some outputs (USB interfaces like the Scarlett 2i2) have no software
-- volume; AppleScript reports "missing value". Show the device name then.
local OUTPUT_DEVICE = [[system_profiler SPAudioDataType -json 2>/dev/null | jq -r '.SPAudioDataType[0]._items[]
  | select(.coreaudio_default_audio_output_device=="spaudio_yes") | ._name' | head -1]]

local function show_volume(v)
	local icon = i.mute
	if v > 66 then
		icon = i.volume[3]
	elseif v > 33 then
		icon = i.volume[2]
	elseif v > 0 then
		icon = i.volume[1]
	end
	volume:set({ icon = { string = icon }, label = { string = tostring(v) } })
	set_on(volume, v > 0, c.lavender)
end

local function refresh_volume()
	sbar.exec("osascript -e 'output volume of (get volume settings)'", function(out)
		local v = tonumber(type(out) == "string" and out:match("%d+") or nil)
		if v then
			show_volume(v)
			return
		end
		sbar.exec(OUTPUT_DEVICE, function(name)
			name = type(name) == "string" and name:gsub("%s+$", "") or ""
			volume:set({
				icon = { string = i.volume[3] },
				label = { string = ui.shorten(name ~= "" and name or "Audio", 12) },
			})
			set_on(volume, true, c.lavender)
		end)
	end)
end

volume:subscribe("volume_change", function(env)
	local v = tonumber(env.INFO)
	if v then
		show_volume(v)
	else
		refresh_volume()
	end
end)
volume:subscribe({ "forced", "system_woke" }, refresh_volume)
volume:subscribe("mouse.clicked", function()
	sbar.exec("open 'x-apple.systempreferences:com.apple.Sound-Settings.extension'")
end)
volume:subscribe("mouse.scrolled", function(env)
	local delta = tonumber(env.INFO.delta) or 0
	sbar.exec(
		"osascript -e 'set volume output volume ((output volume of (get volume settings)) + " .. delta * 2 .. ")'"
	)
end)

-- Bluetooth -------------------------------------------------------------
-- Shows the first connected device that isn't an input device; else "On".
local BT_QUERY = [[system_profiler SPBluetoothDataType -json 2>/dev/null | jq -r '.SPBluetoothDataType[0]
  | (.controller_properties.controller_state // ""),
    ([.device_connected[]? | to_entries[0]
      | select((.value.device_minorType // "") | test("Keyboard|Mouse|Trackpad") | not) | .key][0] // "")']]

bluetooth:set({ update_freq = 30 })
bluetooth:subscribe({ "routine", "forced", "system_woke" }, function()
	sbar.exec(BT_QUERY, function(out)
		out = type(out) == "string" and out or ""
		local state, device = out:match("^%s*(.-)\n(.-)%s*$")
		local on = state == "attrib_on"
		local label = "Off"
		if on then
			label = (device and device ~= "") and ui.shorten(device, 12) or "On"
		end
		bluetooth:set({
			icon = { string = on and ((device and device ~= "") and i.bluetooth_on or i.bluetooth) or i.bluetooth_off },
			label = { string = label },
		})
		set_on(bluetooth, on, c.accent)
	end)
end)
bluetooth:subscribe("mouse.clicked", function()
	sbar.exec("open 'x-apple.systempreferences:com.apple.BluetoothSettings'")
end)

-- Wi-Fi -----------------------------------------------------------------
-- Byte counters for en0 (Ibytes, Obytes); rates are the change between samples.
local COUNTERS = "ipconfig getifaddr en0 >/dev/null 2>&1 && netstat -ibn -I en0 | awk 'NR==2 { print $7, $10 }'"
local last = nil

local function rate(bytes_per_sec)
	if bytes_per_sec < 1000 then
		return string.format("%d Bps", bytes_per_sec)
	end
	local units = { "KBps", "MBps", "GBps" }
	local v, u = bytes_per_sec / 1000, 1
	while v >= 1000 and u < #units do
		v, u = v / 1000, u + 1
	end
	return string.format(v < 100 and "%.1f %s" or "%.0f %s", v, units[u])
end

local function show_wifi(on)
	wifi:set({ icon = { string = on and i.wifi or i.wifi_off, color = on and c.green or c.overlay0 } })
	rate_up:set({ label = { drawing = on } })
	rate_down:set({ label = { drawing = on } })
	wifi:set({ label = { drawing = on } })
end

wifi:set({ update_freq = 2 })
wifi:subscribe({ "routine", "wifi_change", "forced", "system_woke" }, function()
	sbar.exec(COUNTERS, function(out)
		local down, up = (type(out) == "string" and out or ""):match("(%d+)%s+(%d+)")
		if not down then
			last = nil
			show_wifi(false)
			return
		end
		local now = { t = os.time(), down = tonumber(down), up = tonumber(up) }
		if last and now.t > last.t then
			local dt = now.t - last.t
			rate_up:set({ label = { string = rate(math.max(0, (now.up - last.up) // dt)) } })
			rate_down:set({ label = { string = rate(math.max(0, (now.down - last.down) // dt)) } })
		elseif not last then
			rate_up:set({ label = { string = "0 Bps" } })
			rate_down:set({ label = { string = "0 Bps" } })
		end
		last = now
		show_wifi(true)
	end)
end)
for _, item in ipairs({ wifi, rate_up, rate_down }) do
	item:subscribe("mouse.clicked", function()
		sbar.exec("open 'x-apple.systempreferences:com.apple.wifi-settings-extension'")
	end)
end

-- CPU and RAM -----------------------------------------------------------
-- CPU: user + sys from a 1s `top` sample. RAM: app memory + wired +
-- compressed, the "Memory Used" figure Activity Monitor shows.
local SYS_QUERY = [[top -l 2 -n 0 -s 1 | awk '/CPU usage/ { u = $3 + $5 } END { printf "%d ", u }'; ]]
	.. [[vm_stat | awk -v total=$(sysctl -n hw.memsize) '/page size of/ { ps = $8 } /Anonymous pages/ { a = $3 } ]]
	.. [[/Pages purgeable/ { p = $3 } /Pages wired down/ { w = $4 } /occupied by compressor/ { c = $5 } ]]
	.. [[END { printf "%d\n", (a - p + w + c) * ps * 100 / total }']]

local function load_color(pct)
	if pct >= 80 then
		return c.red
	elseif pct >= 50 then
		return c.yellow
	end
	return c.green
end

local sys_busy = false
ram:set({ update_freq = 4 })
ram:subscribe({ "routine", "forced", "system_woke" }, function()
	-- `top` blocks for a second; never stack a second query behind a slow one.
	if sys_busy then
		return
	end
	sys_busy = true
	sbar.exec(SYS_QUERY, function(out)
		sys_busy = false
		local u, m = (type(out) == "string" and out or ""):match("(%d+)%s+(%d+)")
		u, m = tonumber(u), tonumber(m)
		if not u then
			return
		end
		u, m = math.min(u, 100), math.min(m, 100)
		cpu:set({ label = { string = string.format("CPU %d%%", u), color = load_color(u) } })
		ram:set({ label = { string = string.format("RAM %d%%", m), color = load_color(m) } })
	end)
end)
for _, item in ipairs({ cpu, ram }) do
	item:subscribe("mouse.clicked", function()
		sbar.exec("open -a 'Activity Monitor'")
	end)
end

-- Right-to-left order: battery first.
return {
	"status.battery",
	"status.volume",
	"status.bluetooth",
	"status.wifi.down",
	"status.wifi.up",
	"status.wifi",
	"status.sys.ram",
	"status.sys.cpu",
}
