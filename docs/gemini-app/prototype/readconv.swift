import AppKit
import ApplicationServices
let a = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS")[0]
let app = AXUIElementCreateApplication(a.processIdentifier)
func attr(_ el: AXUIElement, _ n: String) -> CFTypeRef? { var x: CFTypeRef?; return AXUIElementCopyAttributeValue(el, n as CFString, &x) == .success ? x : nil }
func s(_ el: AXUIElement, _ n: String) -> String { attr(el, n) as? String ?? "" }
func kids(_ el: AXUIElement) -> [AXUIElement] { attr(el, "AXChildren") as? [AXUIElement] ?? [] }
func walk(_ el: AXUIElement, _ d: Int = 0) -> [AXUIElement] { d > 28 ? [] : [el] + kids(el).flatMap { walk($0, d + 1) } }
let w = (attr(app, "AXWindows") as? [AXUIElement] ?? [])[0]
var lines: [String] = []
for e in walk(w) {
  let r = s(e, "AXRole")
  guard ["AXStaticText", "AXHeading", "AXButton", "AXLink"].contains(r) else { continue }
  let t = [s(e, "AXValue"), s(e, "AXTitle"), s(e, "AXDescription")].filter { !$0.isEmpty }.joined(separator: " | ")
  if !t.isEmpty { lines.append(r.replacingOccurrences(of: "AX", with: "") + ": " + t) }
}
let n = Int(CommandLine.arguments.dropFirst().first ?? "60") ?? 60
for l in lines.suffix(n) { print(l.prefix(300)) }
