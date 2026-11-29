-- Weather from wttr.in, just right of the notch ("e" position). Refreshes every 30 min.
local sbar = require("sketchybar")
local theme = require("theme")
local c, f = theme.colors, theme.font

-- wttr.in %x one-letter condition codes -> Nerd Font weather icons (day, night).
local ICONS = {
	["o"] = { "\u{e30d}", "\u{e32b}" }, -- clear
	["m"] = { "\u{e302}", "\u{e37e}" }, -- partly cloudy
	["mm"] = { "\u{e312}", "\u{e312}" }, -- cloudy
	["mmm"] = { "\u{e312}", "\u{e312}" }, -- very cloudy
	["="] = { "\u{e313}", "\u{e313}" }, -- fog
	["."] = { "\u{e309}", "\u{e326}" }, -- light showers
	["/"] = { "\u{e318}", "\u{e318}" }, -- light rain
	["//"] = { "\u{e318}", "\u{e318}" }, -- heavy showers
	["///"] = { "\u{e318}", "\u{e318}" }, -- heavy rain
	["!/"] = { "\u{e31d}", "\u{e31d}" }, -- thundery showers
	["/!/"] = { "\u{e31d}", "\u{e31d}" }, -- thundery heavy rain
	["*!*"] = { "\u{e31d}", "\u{e31d}" }, -- thundery snow
	["x"] = { "\u{e3ad}", "\u{e3ad}" }, -- sleet
	["x/"] = { "\u{e3ad}", "\u{e3ad}" },
	["*"] = { "\u{e31a}", "\u{e31a}" }, -- snow
	["*/"] = { "\u{e31a}", "\u{e31a}" },
	["**"] = { "\u{e31a}", "\u{e31a}" },
	["*/*"] = { "\u{e31a}", "\u{e31a}" },
}
local UNKNOWN = "\u{e374}"

local weather = sbar.add("item", "weather", {
	position = "e",
	update_freq = 1800,
	icon = { string = UNKNOWN, color = c.subtext0, font = { family = f.family, style = "Regular", size = 15.0 } },
	label = { string = "--°C", color = c.text, padding_left = 8 },
})

local function update()
	sbar.exec("curl -s -m 10 'https://wttr.in/?format=%x|%t&m'", function(out)
		if type(out) ~= "string" then
			return
		end
		local code, temp = out:match("^%s*(.-)|(.-)%s*$")
		if not code or not temp or temp == "" or #temp > 8 then
			return
		end
		local hour = tonumber(os.date("%H"))
		local night = hour < 6 or hour >= 18
		local set = ICONS[code]
		weather:set({
			icon = { string = set and set[night and 2 or 1] or UNKNOWN },
			label = { string = (temp:gsub("^%+", "")) },
		})
	end)
end

weather:subscribe({ "routine", "forced", "system_woke" }, update)
weather:subscribe("mouse.clicked", function()
	sbar.exec("open -a Weather")
end)
update()

return { "weather" }
