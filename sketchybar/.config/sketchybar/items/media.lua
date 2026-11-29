-- Now playing: cover art, title over elapsed/duration, and transport buttons.
-- Data comes from media-control (brew install media-control).
local sbar = require("sketchybar")
local theme = require("theme")
local ui = require("items.ui")
local c, f, i = theme.colors, theme.font, theme.icons

local TEXT_WIDTH = 136
local COVER_PX = 88
local COVER_PT = 22

-- Sits left of the notch ("q"), where SketchyBar lays items out right-to-left,
-- so they are added in reverse on-screen order: controls, time, title, cover.
local CONTROL = { family = f.family, style = "Regular", size = 16.0 }
local next = ui.icon_button("media.next", "q", i.next, { font = CONTROL })
local play = ui.icon_button("media.play", "q", i.play, { font = CONTROL })
local prev = ui.icon_button("media.prev", "q", i.prev, { font = CONTROL })

-- Title over time: time is added first, then a zero-width title. A zero-width
-- item is still offset by its label width here, so padding_right = -TEXT_WIDTH
-- pulls the title back over the time.
local time = sbar.add("item", "media.time", {
	position = "q",
	y_offset = -6,
	padding_right = 6,
	label = { string = "", font = f.small, color = c.overlay0, width = TEXT_WIDTH },
})

local title = sbar.add("item", "media.title", {
	position = "q",
	width = 0,
	padding_right = -TEXT_WIDTH,
	y_offset = 0,
	label = {
		string = "Nothing is playing",
		font = { family = f.family, style = "Bold", size = 11.0 },
		color = c.text,
		width = TEXT_WIDTH,
		max_chars = 20,
	},
})

local cover = sbar.add("item", "media.cover", {
	position = "q",
	padding_right = 8,
	icon = { string = i.note, width = COVER_PT, align = "center", color = c.accent },
	label = { drawing = false },
	background = {
		color = c.button,
		height = COVER_PT,
		corner_radius = 6,
		image = { drawing = false, scale = COVER_PT / COVER_PX, corner_radius = 6 },
	},
})

local function mmss(sec)
	sec = math.floor(tonumber(sec) or 0)
	return string.format("%02d:%02d", sec // 60, sec % 60)
end

local QUERY = [[media-control get --now 2>/dev/null | jq -r 'if . == null then "none" else
  [(.playing // false), (.title // ""), (.artist // ""),
   ((.elapsedTimeNow // .elapsedTime // 0) | floor), ((.duration // 0) | floor),
   (.bundleIdentifier // "")] | @tsv end']]

local current = { key = nil, bundle = nil, cover_n = 0 }

local function load_cover()
	current.cover_n = current.cover_n + 1
	local path = "/tmp/sketchybar-cover-" .. current.cover_n .. ".png"
	local old = "/tmp/sketchybar-cover-" .. (current.cover_n - 1) .. ".png"
	local cmd = string.format(
		"rm -f %s; media-control get 2>/dev/null | jq -r '.artworkData // empty' | base64 -d 2>/dev/null"
			.. " | magick - -resize %dx%d^ -gravity center -extent %dx%d png:%s 2>/dev/null && echo ok",
		old,
		COVER_PX,
		COVER_PX,
		COVER_PX,
		COVER_PX,
		path
	)
	sbar.exec(cmd, function(out)
		local ok = type(out) == "string" and out:find("ok")
		cover:set({
			icon = { drawing = not ok },
			background = { image = ok and { string = path, drawing = true } or { drawing = false } },
		})
	end)
end

local function show_idle()
	current.key = nil
	current.bundle = nil
	title:set({ y_offset = 0, label = { string = "Nothing is playing", color = c.overlay0 } })
	time:set({ label = { string = "" } })
	play:set({ icon = { string = i.play } })
	cover:set({ icon = { drawing = true }, background = { image = { drawing = false } } })
end

local function update()
	sbar.exec(QUERY, function(out)
		if type(out) ~= "string" or out:match("^%s*none") or out:match("^%s*$") then
			show_idle()
			return
		end
		local playing, name, artist, elapsed, duration, bundle = out:match("^(.-)\t(.-)\t(.-)\t(.-)\t(.-)\t(.-)%s*$")
		if not playing or name == "" then
			show_idle()
			return
		end
		current.bundle = bundle
		local key = name .. "\0" .. artist
		if key ~= current.key then
			current.key = key
			title:set({ y_offset = 5, label = { string = name, color = c.text } })
			load_cover()
		end
		local t = mmss(elapsed)
		if tonumber(duration) and tonumber(duration) > 0 then
			t = t .. " / " .. mmss(duration)
		end
		time:set({ label = { string = t } })
		play:set({ icon = { string = playing == "true" and i.pause or i.play } })
	end)
end

local watcher = sbar.add("item", "media.watcher", { drawing = false, updates = true, update_freq = 1 })
watcher:subscribe({ "routine", "forced", "system_woke" }, update)

local function control(cmd)
	return function()
		sbar.exec("media-control " .. cmd .. " 2>/dev/null")
		sbar.delay(0.3, update)
	end
end
prev:subscribe("mouse.clicked", control("previous-track"))
play:subscribe("mouse.clicked", control("toggle-play-pause"))
next:subscribe("mouse.clicked", control("next-track"))

local function open_player()
	if current.bundle and current.bundle ~= "" then
		sbar.exec("open -b " .. current.bundle)
	end
end
cover:subscribe("mouse.clicked", open_player)
title:subscribe("mouse.clicked", open_player)
time:subscribe("mouse.clicked", open_player)

update()

-- Right-to-left order, matching the add order above.
return { "media.next", "media.play", "media.prev", "media.time", "media.title", "media.cover" }
