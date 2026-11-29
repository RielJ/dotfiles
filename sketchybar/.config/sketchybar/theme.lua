-- Single source for colors, fonts and sizes.
-- Palette: Catppuccin Mocha (mauve accent), shared with kitty, tmux, lazygit, nvim, borders and pi.
-- https://catppuccin.com/palette

local function alpha(color, a)
	return (color & 0x00ffffff) | (math.floor(a * 255) << 24)
end

local c = {
	crust = 0xff11111b,
	mantle = 0xff181825,
	base = 0xff1e1e2e,
	surface0 = 0xff313244,
	surface1 = 0xff45475a,
	surface2 = 0xff585b70,
	overlay0 = 0xff6c7086,
	overlay1 = 0xff7f849c,
	subtext0 = 0xffa6adc8,
	subtext1 = 0xffbac2de,
	text = 0xffcdd6f4,
	lavender = 0xffb4befe,
	blue = 0xff89b4fa,
	sky = 0xff89dceb,
	green = 0xffa6e3a1,
	yellow = 0xfff9e2af,
	peach = 0xfffab387,
	red = 0xfff38ba8,
	pink = 0xfff5c2e7,
	mauve = 0xffcba6f7,
	transparent = 0x00000000,
}

c.accent = c.mauve
c.on_accent = c.crust
c.island = alpha(c.base, 0.92)
c.island_border = c.surface0
c.button = c.surface0
c.button_hover = c.surface1
c.alpha = alpha

local family = "JetBrainsMono Nerd Font"

return {
	colors = c,
	font = {
		family = family,
		text = { family = family, style = "Bold", size = 12.0 },
		small = { family = family, style = "Bold", size = 9.0 },
		title = { family = family, style = "ExtraBold", size = 11.5 },
		icon = { family = family, style = "Regular", size = 14.0 },
	},
	size = {
		bar = 38, -- matches the notch safe-area height
		island = 32,
		button = 24,
		radius = 11,
		gap = 6,
		window_gap = 10, -- space between the bar and windows (matches AeroSpace outer.top)
		notch = 240, -- 220pt notch + 10pt breathing room on each side
	},
	icons = {
		search = "\u{f0349}",
		bell = "\u{f009a}",
		prev = "\u{f04ae}",
		play = "\u{f040a}",
		pause = "\u{f03e4}",
		next = "\u{f04ad}",
		note = "\u{f075a}",
		wifi = "\u{f05a9}",
		wifi_off = "\u{f05aa}",
		updown = "\u{f0e79}",
		bluetooth = "\u{f00af}",
		bluetooth_on = "\u{f00b1}",
		bluetooth_off = "\u{f00b2}",
		volume = { "\u{f057f}", "\u{f0580}", "\u{f057e}" }, -- low, medium, high
		mute = "\u{f075f}",
		battery = { "\u{f008e}", "\u{f007a}", "\u{f007c}", "\u{f007e}", "\u{f0080}", "\u{f0079}" }, -- 0..100
		charging = "\u{f0084}",
	},
}
