// Tavern → Gemini App: open a NEW Task-mode conversation in the background and send one short
// wake message. Never retries a send; ambiguous outcomes are reported, not repeated.
// usage: gemini-ax status
//        gemini-ax send --request <id> --message-file <path> --lock <path>
import AppKit
import ApplicationServices
import Foundation

let bundle = "com.google.GeminiMacOS"
typealias AX = AXUIElement
var out: [String: Any] = [:]
let outPath: String? = { let a = CommandLine.arguments; if let i = a.firstIndex(of: "--out"), i + 1 < a.count { return a[i + 1] }; return nil }()
var cleanup: () -> Void = {}
func finish(_ ok: Bool, _ stage: String) -> Never {
  cleanup()
  out["ok"] = ok; out["stage"] = stage
  let d = try! JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
  if let path = outPath { try? d.write(to: URL(fileURLWithPath: path), options: .atomic) }
  print(String(data: d, encoding: .utf8)!)
  exit(ok ? 0 : 2)
}
func attr(_ el: AX, _ n: String) -> CFTypeRef? {
  var x: CFTypeRef?
  return AXUIElementCopyAttributeValue(el, n as CFString, &x) == .success ? x : nil
}
func str(_ el: AX, _ n: String) -> String { attr(el, n) as? String ?? "" }
func kids(_ el: AX, _ n: String = "AXChildren") -> [AX] { attr(el, n) as? [AX] ?? [] }
func walk(_ el: AX, _ d: Int = 0) -> [AX] { d > 24 ? [] : [el] + kids(el).flatMap { walk($0, d + 1) } }
func role(_ x: AX) -> String { str(x, "AXRole") }
func aid(_ x: AX) -> String { str(x, "AXIdentifier") }
func desc(_ x: AX) -> String { str(x, "AXDescription") }
func settable(_ x: AX, _ k: String) -> Bool {
  var b: DarwinBoolean = false
  return AXUIElementIsAttributeSettable(x, k as CFString, &b) == .success && b.boolValue
}
func front() -> String { NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "unknown" }
func pause(_ s: Double) { RunLoop.current.run(until: Date(timeIntervalSinceNow: s)) }
func waitFor(_ t: Double, _ cond: () -> Bool) -> Bool {
  let end = Date().addingTimeInterval(t)
  while Date() < end { if cond() { return true }; pause(0.15) }
  return cond()
}

let args = CommandLine.arguments
let op = args.count > 1 ? args[1] : "status"
func arg(_ name: String) -> String? {
  if let i = args.firstIndex(of: name), i + 1 < args.count { return args[i + 1] }
  return nil
}

if op == "request-trust" {
  let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
  out["trusted"] = AXIsProcessTrustedWithOptions(opts)
  finish(true, "request-trust")
}
out["trusted"] = AXIsProcessTrusted()
guard AXIsProcessTrusted() else { finish(false, "not-trusted") }
let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundle)
guard apps.count == 1 else { out["instances"] = apps.count; finish(false, apps.isEmpty ? "not-running" : "multiple-instances") }
let gem = apps[0]
let app = AXUIElementCreateApplication(gem.processIdentifier)
func standardWindows() -> [AX] { kids(app, "AXWindows").filter { str($0, "AXSubrole") == "AXStandardWindow" } }
out["wasHidden"] = gem.isHidden
// A hidden app exposes no AX windows to a fresh process: unhide without activating, re-hide on exit.
if gem.isHidden && (op == "send" || args.contains("--unhide")) {
  out["unhide"] = gem.unhide()
  cleanup = { cleanup = {}; out["rehide"] = gem.hide() }
  _ = waitFor(3) { !standardWindows().isEmpty }
}
let wins = standardWindows()
guard !wins.isEmpty else { finish(false, "no-window") }
let w = wins.first { attr($0, "AXMain") as? Bool == true } ?? wins[0]
out["windows"] = wins.count
let origFront = front(), pb = NSPasteboard.general.changeCount
let NEW_TITLE = "Gemini - 新对话"

func composers() -> [AX] { walk(w).filter { role($0) == "AXTextArea" && settable($0, "AXValue") } }
func snapshot() -> [String: Any] {
  let items = walk(w)
  let c = items.filter { role($0) == "AXTextArea" && settable($0, "AXValue") }
  return ["title": str(w, "AXTitle"), "minimized": attr(w, "AXMinimized") as? Bool ?? false, "hidden": gem.isHidden,
          "running": items.contains { aid($0) == "stop_button" }, "send": items.contains { aid($0) == "send_button" },
          "composers": c.map { desc($0) }, "draftEmpty": c.allSatisfy { str($0, "AXValue").isEmpty },
          "sheet": items.contains { role($0) == "AXSheet" }, "geminiFront": front() == bundle, "elements": items.count]
}

if op == "status" { out["state"] = snapshot(); finish(true, "status") }
guard op == "send" else { finish(false, "bad-op") }

let rid = arg("--request") ?? "", msgFile = arg("--message-file") ?? "", lock = arg("--lock") ?? ""
guard rid.range(of: "^[A-Za-z0-9-]{8,64}$", options: .regularExpression) != nil, !lock.isEmpty,
      let message = try? String(contentsOfFile: msgFile, encoding: .utf8), message.contains(rid), message.count < 400_000
else { finish(false, "bad-args") }
guard origFront != bundle, !gem.isActive else { finish(false, "gemini-foreground") }
let before = snapshot(); out["before"] = before
guard before["running"] as? Bool == false, before["sheet"] as? Bool == false else { finish(false, "gemini-busy") }
guard before["draftEmpty"] as? Bool == true else { finish(false, "draft-present") }

// 1. New conversation (skip if already on an empty new chat).
if str(w, "AXTitle") != NEW_TITLE {
  let btn = walk(w).filter { role($0) == "AXButton" && desc($0) == "发起新对话" }
  guard btn.count == 1 else { out["newButtons"] = btn.count; finish(false, "no-new-chat-button") }
  out["pressNew"] = AXUIElementPerformAction(btn[0], "AXPress" as CFString).rawValue
  guard waitFor(4, { str(w, "AXTitle") == NEW_TITLE }) else { out["after"] = snapshot(); finish(false, "new-chat-timeout") }
}
// 2. Task mode.
func taskComposer() -> Bool { composers().contains { desc($0) == "分配任务" } }
if !taskComposer() {
  guard let toggle = walk(w).first(where: { aid($0) == "chat-input-mode-assign" }) else { out["after"] = snapshot(); finish(false, "no-task-toggle") }
  out["pressTask"] = AXUIElementPerformAction(toggle, "AXPress" as CFString).rawValue
  guard waitFor(3, taskComposer) else { out["after"] = snapshot(); finish(false, "task-mode-timeout") }
}
let c = composers()
guard c.count == 1, str(c[0], "AXValue").isEmpty else { out["after"] = snapshot(); finish(false, "composer-ambiguous") }
let e = c[0]
// 3. Fill without clipboard or keystrokes.
out["setValue"] = AXUIElementSetAttributeValue(e, "AXValue" as CFString, message as CFString).rawValue
func clear() { AXUIElementSetAttributeValue(e, "AXValue" as CFString, "" as CFString) }
guard waitFor(2, { str(e, "AXValue") == message && walk(w).contains { aid($0) == "send_button" } }) else { clear(); finish(false, "fill-failed") }
let sends = walk(w).filter { aid($0) == "send_button" }
guard sends.count == 1, attr(sends[0], "AXEnabled") as? Bool == true, str(w, "AXTitle") == NEW_TITLE,
      front() == origFront, !gem.isActive else { clear(); out["after"] = snapshot(); finish(false, "pre-send-check") }
if args.contains("--dry") {
  out["dryMatched"] = str(e, "AXValue") == message
  out["dryChars"] = str(e, "AXValue").count
  clear()
  out["dryCleared"] = waitFor(2) { str(e, "AXValue").isEmpty }
  finish(true, "dry")
}
// 4. Single-shot lock: a request is sent at most once, even across crashes.
do { try Data(rid.utf8).write(to: URL(fileURLWithPath: lock), options: .withoutOverwriting) }
catch { clear(); finish(false, "already-attempted") }
out["sentAt"] = ISO8601DateFormatter().string(from: Date())
out["press"] = AXUIElementPerformAction(sends[0], "AXPress" as CFString).rawValue
// 5. Confirm start; never resend.
let started = waitFor(8, { walk(w).contains { aid($0) == "stop_button" } || str(w, "AXTitle") != NEW_TITLE })
out["after"] = snapshot()
out["frontSame"] = front() == origFront
out["clipboardSame"] = NSPasteboard.general.changeCount == pb
finish(started, started ? "sent" : "sent-unconfirmed")
