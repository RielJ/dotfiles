-- Compiles helpers/<name>.swift to ~/.local/share/sketchybar/<name> when the
-- source is newer than the binary (or the binary is missing). Returns the
-- binary path. Needs the Xcode command-line tools (swiftc).
local dir = os.getenv("CONFIG_DIR") or (os.getenv("HOME") .. "/.config/sketchybar")
local out_dir = os.getenv("HOME") .. "/.local/share/sketchybar"

return function(name)
	local src = dir .. "/helpers/" .. name .. ".swift"
	local bin = out_dir .. "/" .. name
	os.execute(
		string.format(
			'mkdir -p "%s" && { [ "%s" -nt "%s" ] || [ ! -x "%s" ]; } && swiftc -O -o "%s" "%s"',
			out_dir,
			src,
			bin,
			bin,
			bin,
			src
		)
	)
	return bin
end
