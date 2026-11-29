-- Builds and (re)starts barguard, which keeps floating windows from
-- overlapping the bar. AeroSpace gaps only apply to tiled windows.
local theme = require("theme")

local bin = require("helpers.build")("barguard")

-- Start it as its own launchd job. As a child of SketchyBar, macOS would
-- check SketchyBar's Accessibility permission instead of barguard's.
-- launchd also restarts it if it exits.
local label = "com.rielj.barguard"
os.execute("launchctl remove " .. label .. " 2>/dev/null; pkill -x barguard; : >/tmp/barguard.log")
os.execute(
	string.format(
		'launchctl submit -l %s -o /tmp/barguard.log -e /tmp/barguard.log -- "%s" %d %d',
		label,
		bin,
		theme.size.bar,
		theme.size.window_gap
	)
)
