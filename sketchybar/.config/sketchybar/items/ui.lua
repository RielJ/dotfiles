-- Small building blocks shared by every island.
local sbar = require("sketchybar")
local theme = require("theme")
local c, s = theme.colors, theme.size

local ui = {}

local spacer_id = 0

-- Empty item used for inner island padding and the gaps between islands.
function ui.spacer(position, width)
	spacer_id = spacer_id + 1
	return sbar.add("item", "spacer." .. spacer_id, {
		position = position,
		width = width,
		icon = { drawing = false },
		label = { drawing = false },
		background = { drawing = false },
	})
end

-- Draw one island. `build` adds the items and returns their names; `pad` is
-- the inner padding on both ends. A gap spacer follows unless `last` is set.
-- On the "q" and "right" sides SketchyBar lays items out right-to-left, so
-- `build` must add them in reverse on-screen order there.
-- `build` may also return an `after` function, called once the island exists:
-- brackets added there draw above the island background (brackets draw in
-- creation order, beneath all items).
function ui.island(position, name, pad, build, last)
	local first = ui.spacer(position, pad)
	local members, after = build()
	local final = ui.spacer(position, pad)
	table.insert(members, 1, first.name)
	table.insert(members, final.name)
	sbar.add("bracket", "island." .. name, members, {
		background = {
			color = c.island,
			border_color = c.island_border,
			border_width = 1,
			height = s.island,
			corner_radius = s.radius,
		},
	})
	-- Guard on type: `return require(...)` passes require's loader data (a path).
	if type(after) == "function" then
		after()
	end
	if not last then
		ui.spacer(position, s.gap)
	end
end

-- Width in points of `text` in a JetBrains Mono font (advance = 0.6 em).
function ui.text_width(text, size)
	return math.ceil(utf8.len(text) * size * 0.6)
end

-- Shorten `text` to `max` characters with a trailing ellipsis.
function ui.shorten(text, max)
	if utf8.len(text) <= max then
		return text
	end
	return text:sub(1, utf8.offset(text, max) - 1) .. "…"
end

-- Show a button background only while the pointer is over the item.
function ui.hover(item, base, hover)
	base = base or c.transparent
	hover = hover or c.button
	item:subscribe("mouse.entered", function()
		sbar.animate("tanh", 8, function()
			item:set({ background = { color = hover } })
		end)
	end)
	item:subscribe("mouse.exited", function()
		sbar.animate("tanh", 8, function()
			item:set({ background = { color = base } })
		end)
	end)
end

-- Icon-only button with no background until hovered.
function ui.icon_button(name, position, icon, opts)
	opts = opts or {}
	local item = sbar.add("item", name, {
		position = position,
		padding_left = opts.padding_left or 1,
		padding_right = opts.padding_right or 1,
		icon = {
			string = icon,
			color = opts.color or c.text,
			font = opts.font,
			width = opts.width or s.button,
			align = "center",
		},
		label = { drawing = false },
		background = { color = c.transparent, height = s.button, corner_radius = 7 },
	})
	ui.hover(item)
	return item
end

return ui
