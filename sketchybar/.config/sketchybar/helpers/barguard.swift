// barguard: keeps windows from overlapping SketchyBar.
//
// AeroSpace's gaps only apply to tiled windows. Floating windows (Finder,
// Preview, ...) take macOS's visible frame, which starts right under the
// notch, so zoom/fill puts them against the bar. This watches every regular
// app's windows through the Accessibility API and pushes any standard window
// whose top edge is above `bar + gap` down to that line, shrinking it if it
// would then run past the bottom of the screen.
//
// Usage: barguard <bar height> <gap>
// Needs its own Accessibility permission (System Settings > Privacy &
// Security > Accessibility). Rebuilding changes the ad-hoc signature, so
// the grant has to be renewed after editing this file.
import AppKit
import ApplicationServices

let args = CommandLine.arguments
let barHeight = args.count > 1 ? Double(args[1]) ?? 38 : 38
let gap = args.count > 2 ? Double(args[2]) ?? 18 : 18
let minHeight = 120.0

var observers: [pid_t: AXObserver] = [:]

func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
	var value: CFTypeRef?
	guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
	return value as? T
}

func point(_ element: AXUIElement, _ name: String) -> CGPoint? {
	guard let raw: AXValue = attribute(element, name) else { return nil }
	var p = CGPoint.zero
	return AXValueGetValue(raw, .cgPoint, &p) ? p : nil
}

func size(_ element: AXUIElement) -> CGSize? {
	guard let raw: AXValue = attribute(element, kAXSizeAttribute) else { return nil }
	var s = CGSize.zero
	return AXValueGetValue(raw, .cgSize, &s) ? s : nil
}

// Screen geometry in AX coordinates (origin at the top-left of the primary
// screen, y growing downwards): the top edge and the visible bottom edge.
func bounds(containing p: CGPoint) -> (top: Double, bottom: Double)? {
	guard let primary = NSScreen.screens.first else { return nil }
	let ph = primary.frame.height
	for screen in NSScreen.screens {
		let f = screen.frame
		let top = ph - f.maxY
		let rect = CGRect(x: f.minX, y: top, width: f.width, height: f.height)
		if rect.contains(p) {
			return (top, ph - screen.visibleFrame.minY)
		}
	}
	return nil
}

func clamp(_ window: AXUIElement) {
	guard let subrole: String = attribute(window, kAXSubroleAttribute),
		subrole == kAXStandardWindowSubrole as String
	else { return }
	if let fullscreen: Bool = attribute(window, "AXFullScreen"), fullscreen { return }
	guard let pos = point(window, kAXPositionAttribute), let sz = size(window) else { return }
	let center = CGPoint(x: pos.x + sz.width / 2, y: pos.y + min(sz.height / 2, 10))
	guard let screen = bounds(containing: center) else { return }
	let minY = screen.top + barHeight + gap
	guard pos.y < minY - 0.5 else { return }

	var newPos = CGPoint(x: pos.x, y: minY)
	var newSize = sz
	if minY + sz.height > screen.bottom {
		newSize.height = max(minHeight, screen.bottom - minY)
	}
	if newSize != sz, let v = AXValueCreate(.cgSize, &newSize) {
		AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, v)
	}
	if let v = AXValueCreate(.cgPoint, &newPos) {
		AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, v)
	}
}

let callback: AXObserverCallback = { observer, element, notification, _ in
	if (notification as String) == kAXWindowCreatedNotification as String {
		for name in [kAXWindowMovedNotification, kAXWindowResizedNotification] {
			AXObserverAddNotification(observer, element, name as CFString, nil)
		}
	}
	clamp(element)
}

func watch(_ app: NSRunningApplication) {
	guard app.activationPolicy == .regular, observers[app.processIdentifier] == nil else { return }
	let pid = app.processIdentifier
	var observer: AXObserver?
	guard AXObserverCreate(pid, callback, &observer) == .success, let obs = observer else { return }
	let element = AXUIElementCreateApplication(pid)
	AXObserverAddNotification(obs, element, kAXWindowCreatedNotification as CFString, nil)
	let windows: [AXUIElement] = attribute(element, kAXWindowsAttribute) ?? []
	for window in windows {
		for name in [kAXWindowMovedNotification, kAXWindowResizedNotification] {
			AXObserverAddNotification(obs, window, name as CFString, nil)
		}
		clamp(window)
	}
	CFRunLoopAddSource(CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(obs), .defaultMode)
	observers[pid] = obs
}

func start() {
	for app in NSWorkspace.shared.runningApplications { watch(app) }
	let center = NSWorkspace.shared.notificationCenter
	center.addObserver(forName: NSWorkspace.didLaunchApplicationNotification, object: nil, queue: .main) { note in
		if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication {
			// Give the app a moment to register its accessibility element.
			DispatchQueue.main.asyncAfter(deadline: .now() + 1) { watch(app) }
		}
	}
	center.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { note in
		if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication {
			observers[app.processIdentifier] = nil
		}
	}
}

// Wait for Accessibility permission instead of exiting, so granting it
// later takes effect without a restart.
func waitForTrust() {
	if AXIsProcessTrusted() {
		start()
	} else {
		FileHandle.standardError.write("barguard: waiting for Accessibility permission\n".data(using: .utf8)!)
		DispatchQueue.main.asyncAfter(deadline: .now() + 5) { waitForTrust() }
	}
}

// Ask once so the binary is listed (and prompted) in System Settings.
let promptKey = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
_ = AXIsProcessTrustedWithOptions([promptKey: true] as CFDictionary)
waitForTrust()
RunLoop.main.run()
