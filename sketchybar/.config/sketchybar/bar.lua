local sbar = require("sketchybar")
local theme = require("theme")
local c, f, s = theme.colors, theme.font, theme.size

-- The bar itself is invisible; each group draws its own island.
sbar.bar({
	position = "top",
	height = s.bar,
	margin = 8,
	y_offset = 0,
	padding_left = 0,
	padding_right = 0,
	color = c.transparent,
	border_width = 0,
	notch_width = s.notch,
	topmost = "window",
	sticky = true,
	shadow = false,
})

sbar.default({
	updates = "when_shown",
	padding_left = 0,
	padding_right = 0,
	icon = {
		font = f.icon,
		color = c.text,
		padding_left = 0,
		padding_right = 0,
	},
	label = {
		font = f.text,
		color = c.text,
		padding_left = 0,
		padding_right = 0,
	},
	background = {
		height = s.button,
		corner_radius = 7,
		border_width = 0,
	},
	popup = { drawing = false },
	scroll_texts = true,
})
