local sbar = require("sketchybar")

-- Bundle the initial configuration into one message to sketchybar.
sbar.begin_config()
require("bar")
require("items")
sbar.end_config()

-- Run the event loop so Lua callbacks fire.
sbar.event_loop()
