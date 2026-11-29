// winx: print "<window-id> <center-x>" for every normal on-screen window.
//
// The window id is the CGWindowID, which is the same id AeroSpace reports as
// %{window-id}. AeroSpace's `focus left/right` moves between windows by their
// center, so sorting a workspace's icons by center x matches that navigation.
// Reading bounds needs no permissions.
import CoreGraphics
import Foundation

let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
	exit(0)
}
var out = ""
for window in list {
	guard (window[kCGWindowLayer as String] as? Int) == 0,
		let id = window[kCGWindowNumber as String] as? Int,
		let bounds = window[kCGWindowBounds as String] as? [String: Double],
		let x = bounds["X"], let width = bounds["Width"]
	else { continue }
	out += "\(id) \(Int(x + width / 2))\n"
}
FileHandle.standardOutput.write(out.data(using: .utf8)!)
