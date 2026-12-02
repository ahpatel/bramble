import Capacitor
import UIKit

// The iOS display settings a WKWebView doesn't pass on to the page: the text size (Dynamic Type,
// including a size set for Bramble alone), Bold Text, Increase Contrast and Reduce Transparency.
// Reported when asked and again on every change. See docs/display-accessibility.md.
@objc(DisplaySettingsPlugin)
public class DisplaySettingsPlugin: CAPPlugin, CAPBridgedPlugin {
	public let identifier = "DisplaySettingsPlugin"
	public let jsName = "DisplaySettings"
	public let pluginMethods: [CAPPluginMethod] = [
		CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "setTextSize", returnType: CAPPluginReturnPromise),
	]

	override public func load() {
		let names = [
			UIContentSizeCategory.didChangeNotification,
			UIAccessibility.boldTextStatusDidChangeNotification,
			UIAccessibility.darkerSystemColorsStatusDidChangeNotification,
			UIAccessibility.reduceTransparencyStatusDidChangeNotification,
		]
		for name in names {
			NotificationCenter.default.addObserver(
				self, selector: #selector(changed), name: name, object: nil)
		}
	}

	@objc private func changed() {
		DispatchQueue.main.async { self.notifyListeners("change", data: Self.current()) }
	}

	@objc func get(_ call: CAPPluginCall) {
		DispatchQueue.main.async { call.resolve(Self.current()) }
	}

	/// Settings' Text size for the AutoFill extension, through the App Group: a step, or nothing for
	/// System, where the extension follows Dynamic Type itself.
	@objc func setTextSize(_ call: CAPPluginCall) {
		let defaults = UserDefaults(suiteName: BrambleVault.appGroup)
		if let step = call.getDouble("step") {
			defaults?.set(step, forKey: BrambleVault.textSizeKey)
		} else {
			defaults?.removeObject(forKey: BrambleVault.textSizeKey)
		}
		call.resolve()
	}

	/// Main thread. The text size is the body style's size against its size at the default
	/// (Large): 17pt is 1, the largest accessibility size's 53pt is 3.12. The font's own size, as
	/// UIFontMetrics.scaledValue follows a gentler curve (48pt there).
	private static func current() -> [String: Any] {
		let traits = UITraitCollection(
			preferredContentSizeCategory: UIApplication.shared.preferredContentSizeCategory)
		let body = UIFont.preferredFont(forTextStyle: .body, compatibleWith: traits).pointSize
		return [
			"textScale": body / 17,
			"boldText": UIAccessibility.isBoldTextEnabled,
			"increaseContrast": UIAccessibility.isDarkerSystemColorsEnabled,
			"reduceTransparency": UIAccessibility.isReduceTransparencyEnabled,
		]
	}
}
