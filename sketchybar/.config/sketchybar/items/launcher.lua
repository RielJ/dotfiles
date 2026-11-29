-- Search (Raycast) and notifications (Notification Center) buttons.
-- Each is its own small island, so init.lua builds them separately.
local sbar = require("sketchybar")
local theme = require("theme")
local ui = require("items.ui")
local i = theme.icons

local M = {}

function M.search()
	local item = ui.icon_button("launcher.search", "left", i.search, { width = 26 })
	item:subscribe("mouse.clicked", function()
		sbar.exec("open -a Raycast")
	end)
	return { item.name }
end

function M.bell()
	local item = ui.icon_button("launcher.bell", "left", i.bell, { width = 26 })
	-- Clicking the menu-bar clock is the only scriptable way to open
	-- Notification Center. Needs Accessibility permission for sketchybar.
	item:subscribe("mouse.clicked", function()
		sbar.exec(
			[[osascript -e 'tell application "System Events" to tell process "ControlCenter" to click menu bar item "Clock" of menu bar 1']]
		)
	end)
	return { item.name }
end

return M
