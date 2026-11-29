-- Clock at the far right of the status island: time over the full date.
local sbar = require("sketchybar")
local theme = require("theme")
local ui = require("items.ui")
local c, f = theme.colors, theme.font

-- Both lines are centered in a slot as wide as today's longer line; the slot
-- is resized only when that width changes (once a day at most).
local WIDTH = ui.text_width("Monday, November 30", f.small.size)

-- Right-side items are laid out right-to-left: the bottom label is
-- added first, then a zero-width top label. SketchyBar still offsets a
-- zero-width item by its label width there, so padding_right = -WIDTH pulls
-- it back over the bottom label.
local date = sbar.add("item", "clock.date", {
	position = "right",
	y_offset = -6,
	label = { font = f.small, color = c.subtext0, width = WIDTH, align = "center", string = "" },
})
local time = sbar.add("item", "clock.time", {
	position = "right",
	width = 0,
	padding_right = -WIDTH,
	y_offset = 5,
	label = { font = f.title, color = c.accent, width = WIDTH, align = "center", string = "" },
})

local function tick()
	local t = os.date("%I:%M:%S %p")
	local d = os.date("%A, %B ") .. tonumber(os.date("%d"))
	local w = math.max(ui.text_width(t, f.title.size), ui.text_width(d, f.small.size))
	if w ~= WIDTH then
		WIDTH = w
		date:set({ label = { width = w } })
		time:set({ padding_right = -w, label = { width = w } })
	end
	time:set({ label = { string = t } })
	date:set({ label = { string = d } })
end

time:set({ update_freq = 1 })
time:subscribe({ "routine", "forced", "system_woke" }, tick)
for _, item in ipairs({ time, date }) do
	item:subscribe("mouse.clicked", function()
		sbar.exec("open -a Calendar")
	end)
end
tick()

-- Right-to-left order: date first.
return { "clock.date", "clock.time" }
