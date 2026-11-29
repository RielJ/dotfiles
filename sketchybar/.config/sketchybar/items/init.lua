-- Layout. Each group is a floating island; see ui.island for padding and gaps.
local ui = require("items.ui")
local launcher = require("items.launcher")

-- Left: search, notifications, workspaces.
ui.island("left", "search", 3, launcher.search)
ui.island("left", "bell", 3, launcher.bell)
ui.island("left", "workspaces", 4, function()
	local ws = require("items.workspaces")
	return ws.names, ws.after
end, true)

-- Left of the notch: now playing.
ui.island("q", "media", 6, function()
	return require("items.media")
end, true)

-- Right of the notch: weather.
ui.island("e", "weather", 12, function()
	return require("items.weather")
end, true)

-- Right, laid out right-to-left: the clock sits at the far edge of the
-- status island, so it is added before the status pills.
ui.island("right", "status", 4, function()
	-- Extra room between the clock and the island's right edge.
	local edge = ui.spacer("right", 6).name
	local names = require("items.clock")
	table.insert(names, 1, edge)
	table.insert(names, ui.spacer("right", 10).name)
	for _, name in ipairs(require("items.status")) do
		table.insert(names, name)
	end
	return names
end, true)
