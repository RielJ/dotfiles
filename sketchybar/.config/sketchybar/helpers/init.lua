-- Add the SbarLua module (installed to ~/.local/share/sketchybar_lua) to the cpath.
package.cpath = package.cpath .. ";" .. os.getenv("HOME") .. "/.local/share/sketchybar_lua/?.so"
