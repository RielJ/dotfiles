-- AeroSpace workspaces as numbered buttons. The focused one is an accent outline
-- that slides open to show the real icon of each app on it:
-- [1 <app> <app> <app>] [2] ... [0]. Icons keep window order; all but the
-- focused app sit under a translucent island-colored overlay so they read as dimmed.
-- Occupied workspaces get a button background; empty ones are dimmed.
local sbar = require("sketchybar")
local theme = require("theme")
local ui = require("items.ui")
local c = theme.colors

local COUNT = 10
local SIZE = theme.size.button
local GAP = 4 -- between pills
local FONT = { family = theme.font.family, style = "Bold", size = 11.0 }
-- App icons come from macOS via `app.<bundle-id>`. At scale 0.55 they are
-- ~18pt, which fits the 24pt pill.
local ICON_SCALE = 0.55
local SLOT = 22 -- width per icon
local END_PAD = 4 -- after the last icon
local MAX_ICONS = 5 -- keeps the island clear of now playing
-- Images have no opacity setting, so non-focused icons are dimmed by
-- drawing the icon layer (which paints after the background image) as a
-- translucent square in the island color over them.
local DIM = 0.6

-- Each workspace is its number, MAX_ICONS icon slots and an end pad, all
-- under one bracket that draws the pill. Slots and pad are zero-width unless focused.
local nums, slots, ends, pills = {}, {}, {}, {}
-- windows: workspace -> bundle ids in window order (cached for every
-- workspace, so a switch can animate before AeroSpace answers).
-- last_focus: workspace -> bundle id of the app last focused there.
local state = { focused = nil, occupied = {}, windows = {}, last_focus = {} }

local function style(ws)
	if ws == state.focused then
		return { bg = c.transparent, fg = c.accent, border = c.accent }
	elseif state.occupied[ws] then
		return { bg = c.button, fg = c.text, border = c.transparent }
	end
	return { bg = c.transparent, fg = c.overlay0, border = c.transparent }
end

-- Animation length in frames (SketchyBar runs at 60 fps).
local FRAMES = 12

-- What each workspace last rendered, so render() touches only items whose
-- state changed. Re-setting an unchanged item inside sbar.animate restarts
-- its animation, which made overlapping events stutter.
local drawn = {}

-- Apps in window order, each once. Order stays fixed when focus changes;
-- only the dimming moves.
local function apps_on(ws)
	local apps, seen = {}, {}
	for _, app in ipairs(state.windows[ws] or {}) do
		if not seen[app] then
			seen[app] = true
			apps[#apps + 1] = app
		end
	end
	return apps
end

-- The app shown undimmed: the last one focused on ws if it is still there,
-- else the first.
local function lit_app(ws, apps)
	local want = state.last_focus[ws]
	for _, app in ipairs(apps) do
		if app == want then
			return app
		end
	end
	return apps[1]
end

local function render()
	local focused_apps = apps_on(state.focused)
	local shown = math.min(#focused_apps, MAX_ICONS)
	local lit = lit_app(state.focused, focused_apps)
	local hide_later = {}
	sbar.animate("tanh", FRAMES, function()
		for ws, num in pairs(nums) do
			local st = style(ws)
			local open = ws == state.focused
			local apps = {}
			for k = 1, open and shown or 0 do
				apps[k] = focused_apps[k]
			end
			local key = st.bg
				.. ":"
				.. st.fg
				.. ":"
				.. st.border
				.. ":"
				.. table.concat(apps, ",")
				.. ":"
				.. (open and lit or "")
			local prev = drawn[ws]
			if prev ~= key then
				drawn[ws] = key
				num:set({ icon = { color = st.fg } })
				if pills[ws] then
					pills[ws]:set({ background = { color = st.bg, border_color = st.border } })
				end
				for k, slot in ipairs(slots[ws]) do
					local app = apps[k]
					if app then
						slot:set({
							background = {
								drawing = true,
								image = { string = "app." .. app, scale = ICON_SCALE },
							},
							icon = { width = SLOT, background = { drawing = app ~= lit } },
						})
					else
						-- Shrink in place; hide the image once the shrink is done.
						slot:set({
							background = { image = { scale = 0.0 } },
							icon = { width = 0, background = { drawing = false } },
						})
						hide_later[#hide_later + 1] = { ws = ws, slot = slot, k = k }
					end
				end
				-- icon.padding_* set inside sbar.animate is dropped, so the
				-- trailing pad is its own zero-width-when-closed item.
				ends[ws]:set({ icon = { width = #apps > 0 and END_PAD or 0 } })
			end
		end
	end)
	if #hide_later > 0 then
		sbar.delay(FRAMES / 60 + 0.05, function()
			for _, h in ipairs(hide_later) do
				-- Skip slots that were reopened meanwhile.
				local still_closed = h.ws ~= state.focused or h.k > math.min(#apps_on(state.focused), MAX_ICONS)
				if still_closed then
					h.slot:set({ background = { drawing = false } })
				end
			end
		end)
	end
end

local members = {}
for i = 1, COUNT do
	local ws = tostring(i)
	if i > 1 then
		table.insert(members, ui.spacer("left", GAP).name)
	end
	nums[ws] = sbar.add("item", "ws." .. ws, {
		position = "left",
		padding_left = 0,
		padding_right = 0,
		icon = {
			string = i == 10 and "0" or ws,
			width = SIZE,
			align = "center",
			color = c.overlay0,
			font = FONT,
		},
		label = { drawing = false },
		click_script = "aerospace workspace " .. ws,
	})
	table.insert(members, nums[ws].name)
	slots[ws] = {}
	for k = 1, MAX_ICONS do
		local slot = sbar.add("item", ("ws.%s.app.%d"):format(ws, k), {
			position = "left",
			padding_left = 0,
			padding_right = 0,
			background = {
				drawing = false,
				color = c.transparent,
				height = SIZE,
				image = { scale = 0.0 },
			},
			-- The icon layer is only an overlay: an empty string with a
			-- fixed-size background that covers the app image.
			icon = {
				string = "",
				width = 0, -- SLOT when shown; sizes the item, so brackets follow it
				padding_left = 0,
				padding_right = 0,
				background = {
					drawing = false,
					color = c.alpha(c.base, DIM),
					height = SIZE - 4,
					corner_radius = 5,
				},
			},
			label = { drawing = false },
			click_script = "aerospace workspace " .. ws,
		})
		slots[ws][k] = slot
		table.insert(members, slot.name)
	end
	ends[ws] = sbar.add("item", "ws." .. ws .. ".end", {
		position = "left",
		padding_left = 0,
		padding_right = 0,
		icon = { string = "", width = 0, padding_left = 0, padding_right = 0 },
		label = { drawing = false },
		click_script = "aerospace workspace " .. ws,
	})
	table.insert(members, ends[ws].name)
end

-- During sleep or lock AeroSpace reports a pseudo-workspace called
-- "loginwindow"; ignore it so the buttons keep their last real state.
-- One query in flight at a time; events that arrive meanwhile queue one rerun.
-- Sections split by "--": focused workspace, focused app, and every window
-- as "workspace|bundle-id". Bundle ids become icons via `app.<bundle-id>`.
local WINX = require("helpers.build")("winx")
local QUERY = "aerospace list-workspaces --focused 2>/dev/null; echo '--';"
	.. " aerospace list-windows --focused --format '%{app-bundle-id}' 2>/dev/null; echo '--';"
	.. " aerospace list-windows --all --format '%{workspace}|%{window-id}|%{app-bundle-id}' 2>/dev/null; echo '--';"
	.. " '"
	.. WINX
	.. "' 2>/dev/null"

local function lines(text)
	local out = {}
	for raw in (text or ""):gmatch("[^\n]+") do
		local line = raw:gsub("^%s+", ""):gsub("%s+$", "")
		if line ~= "" then
			out[#out + 1] = line
		end
	end
	return out
end

-- ws -> { [window id] = rank }: left-to-right order from the last time the
-- workspace was on screen. Hidden workspaces have no usable positions
-- (AeroSpace parks their windows in a screen corner), so they reuse this.
local rank = {}

-- Bundle ids of ws's windows, left to right by window center: the order
-- AeroSpace's `focus left/right` walks. centers is nil for hidden workspaces.
local function ordered(ws, list, centers)
	local known = rank[ws] or {}
	for i, w in ipairs(list) do
		w.pos = (centers and centers[w.id]) or nil
		w.prev = known[w.id] or (1000 + i)
		w.i = i
	end
	-- Positions only mean something once the windows are laid out: right after
	-- a switch they can all still sit in the hiding corner.
	local spread = false
	for _, w in ipairs(list) do
		if w.pos == nil then
			spread = false
			break
		end
		if w.pos ~= list[1].pos then
			spread = true
		end
	end
	if #list == 1 and list[1].pos then
		spread = true
	end
	table.sort(list, function(a, b)
		if spread and a.pos ~= b.pos then
			return a.pos < b.pos
		end
		if a.prev ~= b.prev then
			return a.prev < b.prev
		end
		return a.i < b.i
	end)
	local apps, next_rank = {}, {}
	for i, w in ipairs(list) do
		next_rank[w.id] = i
		apps[i] = w.app
	end
	rank[ws] = next_rank
	return apps
end

local busy, again = false, false

local function refresh()
	if busy then
		again = true
		return
	end
	busy = true
	sbar.exec(QUERY, function(out)
		busy = false
		if type(out) == "string" then
			local parts = {}
			for section in (out .. "\n--"):gmatch("(.-)\n?%-%-") do
				parts[#parts + 1] = section
			end
			local focused = lines(parts[1])[1]
			local center = {}
			for _, line in ipairs(lines(parts[4])) do
				local id, x = line:match("^(%d+) (%-?%d+)$")
				if id then
					center[id] = tonumber(x)
				end
			end
			local entries, occupied = {}, {}
			for _, line in ipairs(lines(parts[3])) do
				local ws, id, app = line:match("^(.-)|(.-)|(.*)$")
				if ws and ws ~= "" then
					occupied[ws] = true
					entries[ws] = entries[ws] or {}
					if app ~= "" then
						table.insert(entries[ws], { id = id, app = app })
					end
				end
			end
			local windows = {}
			for ws, list in pairs(entries) do
				windows[ws] = ordered(ws, list, ws == focused and center or nil)
			end
			if focused and focused ~= "loginwindow" and not occupied.loginwindow then
				state.focused = focused
				state.occupied = occupied
				state.windows = windows
				local app = lines(parts[2])[1]
				if app then
					state.last_focus[focused] = app
				end
				render()
			end
		end
		if again then
			again = false
			refresh()
		end
	end)
end

sbar.add("event", "aerospace_workspace_change")
-- Sent by the AeroSpace move/join/layout bindings: window order can change
-- without the focused app changing.
sbar.add("event", "aerospace_layout_change")

local watcher = sbar.add("item", "ws.watcher", { drawing = false, updates = true })
watcher:subscribe("aerospace_workspace_change", function(env)
	-- Animate at once from the cached windows; the query that follows only
	-- corrects what changed. AeroSpace answers CLI queries slowly while it is
	-- still moving windows, which is what made switches lag.
	local f = env.FOCUSED_WORKSPACE
	if f and f ~= "" and f ~= "loginwindow" and f ~= state.focused then
		state.focused = f
		render()
	end
	refresh()
end)
watcher:subscribe({
	"aerospace_layout_change",
	"front_app_switched",
	"space_windows_change",
	"display_change",
}, function()
	refresh()
end)
watcher:subscribe("system_woke", function()
	sbar.delay(1.0, refresh)
end)

-- Pill brackets must be created after the island bracket so they draw above
-- its background; ui.island calls this once the island exists.
local function add_pills()
	for i = 1, COUNT do
		local ws = tostring(i)
		local group = { nums[ws].name }
		for _, slot in ipairs(slots[ws]) do
			group[#group + 1] = slot.name
		end
		group[#group + 1] = ends[ws].name
		pills[ws] = sbar.add("bracket", "ws." .. ws .. ".pill", group, {
			background = {
				color = c.transparent,
				border_color = c.transparent,
				border_width = 1,
				height = SIZE,
				corner_radius = 7,
			},
		})
	end
	refresh()
end

return { names = members, after = add_pills }
