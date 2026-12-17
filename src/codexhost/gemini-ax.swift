// Tavern Studio → Gemini App helper (macOS Accessibility). The reader compiles it on this Mac.
//
//   gemini-ax status
//     A read-only snapshot as one JSON line.
//   gemini-ax probe
//     Everything send does short of sending: new Task conversation, fill a test line, clear it.
//   gemini-ax send --request <id> --handoff <dir>
//     Opens a NEW Task-mode conversation without bringing Gemini forward, writes <dir>/<id>.md into
//     the composer through AXValue (no clipboard, no keystrokes) and presses send exactly once.
//     <dir>/<id>.lock makes the send single-shot even across crashes and repeated commands; the
//     outcome goes to <dir>/<id>.ax.json. An uncertain result is reported, never retried.
//
// Controls are found by identifier (send_button, stop_button, chat-input-mode-assign) or by the
// ⇧⌘O shortcut in the new-chat button's help text, so a translated Gemini UI still works.
import AppKit
import ApplicationServices
import Darwin
import Foundation

let helperVersion = 1
let bundle = "com.google.GeminiMacOS"
typealias AX = AXUIElement
var out: [String: Any] = ["version": helperVersion]
var resultPath: String?
var requestId = ""
var cleanup: () -> Void = {}

func emit(_ ok: Bool, _ stage: String) -> Never {
  cleanup()
  cleanup = {}
  out["ok"] = ok
  out["stage"] = stage
  let data = (try? JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])) ?? Data("{}".utf8)
  if let path = resultPath {
    let tmp = path + ".\(getpid()).tmp"
    if FileManager.default.createFile(atPath: tmp, contents: data, attributes: [.posixPermissions: 0o600]) {
      if rename(tmp, path) != 0 { unlink(tmp) }
    }
  }
  print(String(data: data, encoding: .utf8) ?? "{}")
  if !requestId.isEmpty {
    print("[TAVERN_GEMINI_SENT] turnKey=\(requestId) status=\(ok ? "sent" : "failed") stage=\(stage)")
  }
  exit(ok ? 0 : 2)
}

func attr(_ el: AX, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(el, name as CFString, &value) == .success ? value : nil
}
func str(_ el: AX, _ name: String) -> String { attr(el, name) as? String ?? "" }
func flag(_ el: AX, _ name: String) -> Bool { (attr(el, name) as? Bool) ?? ((attr(el, name) as? NSNumber)?.boolValue ?? false) }
func kids(_ el: AX, _ name: String = "AXChildren") -> [AX] { attr(el, name) as? [AX] ?? [] }
func walk(_ el: AX, _ depth: Int = 0) -> [AX] { depth > 28 ? [] : [el] + kids(el).flatMap { walk($0, depth + 1) } }
func role(_ el: AX) -> String { str(el, "AXRole") }
func ident(_ el: AX) -> String { str(el, "AXIdentifier") }
func settable(_ el: AX, _ name: String) -> Bool {
  var ok: DarwinBoolean = false
  return AXUIElementIsAttributeSettable(el, name as CFString, &ok) == .success && ok.boolValue
}
func press(_ el: AX) -> Int32 { AXUIElementPerformAction(el, "AXPress" as CFString).rawValue }
func frontmost() -> String { NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "unknown" }
func pause(_ seconds: Double) { RunLoop.current.run(until: Date(timeIntervalSinceNow: seconds)) }
func waitFor(_ seconds: Double, _ condition: () -> Bool) -> Bool {
  let end = Date().addingTimeInterval(seconds)
  while Date() < end {
    if condition() { return true }
    pause(0.15)
  }
  return condition()
}

let args = CommandLine.arguments
let op = args.count > 1 ? args[1] : "status"
func option(_ name: String) -> String? {
  guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
  return args[i + 1]
}

// Arguments first, so a malformed command never touches Gemini.
var messageText = ""
var lockPath = ""
if op == "send" {
  let id = option("--request") ?? ""
  guard id.range(of: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", options: .regularExpression) != nil
  else { emit(false, "bad-request") }
  requestId = id
  let dir = option("--handoff") ?? ""
  var info = stat()
  guard dir.hasPrefix("/"), lstat(dir, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR else { emit(false, "bad-handoff") }
  resultPath = dir + "/" + id + ".ax.json"
  lockPath = dir + "/" + id + ".lock"
  if FileManager.default.fileExists(atPath: lockPath) { resultPath = nil; emit(false, "already-attempted") }
  guard let text = try? String(contentsOfFile: dir + "/" + id + ".md", encoding: .utf8),
        text.contains(id), text.count <= 400_000 else { emit(false, "bad-message") }
  messageText = text
} else if op == "probe" {
  messageText = "酒馆书房连接测试（不会发送）"
} else if op != "status" {
  emit(false, "bad-command")
}
let acting = op != "status"

out["trusted"] = AXIsProcessTrusted()
guard AXIsProcessTrusted() else { emit(false, "not-trusted") }
let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundle)
out["geminiRunning"] = !apps.isEmpty
guard apps.count == 1 else { emit(false, apps.isEmpty ? "gemini-not-running" : "gemini-multiple") }
let gemini = apps[0]
let app = AXUIElementCreateApplication(gemini.processIdentifier)
func windows() -> [AX] { kids(app, "AXWindows").filter { str($0, "AXSubrole") == "AXStandardWindow" } }
out["hidden"] = gemini.isHidden
out["foreground"] = frontmost() == bundle
let originalFront = frontmost()
let clipboard = NSPasteboard.general.changeCount

// A hidden app shows no windows to a new process. Unhide it without activating, hide it again after.
if gemini.isHidden && acting {
  out["unhide"] = gemini.unhide()
  cleanup = { out["rehide"] = gemini.hide() }
  _ = waitFor(3) { !windows().isEmpty }
}
// A closed window: the reopen event a Dock click sends brings one back, here without activating.
if windows().isEmpty && acting, let url = gemini.bundleURL {
  let config = NSWorkspace.OpenConfiguration()
  config.activates = false
  config.addsToRecentItems = false
  var opened = false
  NSWorkspace.shared.openApplication(at: url, configuration: config) { _, error in
    out["reopen"] = error == nil
    opened = true
  }
  _ = waitFor(5) { opened && !windows().isEmpty }
}
let all = windows()
out["windows"] = all.count
guard let window = all.first(where: { flag($0, "AXMain") }) ?? all.first else {
  emit(!acting, acting ? "no-window" : "status")
}
func elements() -> [AX] { walk(window) }
func composers(_ items: [AX]) -> [AX] { items.filter { role($0) == "AXTextArea" && settable($0, "AXValue") } }
func assignToggle(_ items: [AX]) -> AX? { items.first { ident($0) == "chat-input-mode-assign" } }
func snapshot() -> [String: Any] {
  let items = elements()
  let boxes = composers(items)
  return [
    "minimized": flag(window, "AXMinimized"), "hidden": gemini.isHidden, "foreground": frontmost() == bundle,
    "running": items.contains { ident($0) == "stop_button" }, "dialog": items.contains { role($0) == "AXSheet" },
    "newChat": assignToggle(items) != nil, "taskMode": assignToggle(items).map { flag($0, "AXSelected") } ?? false,
    "composers": boxes.count, "draftEmpty": boxes.allSatisfy { str($0, "AXValue").isEmpty },
  ]
}

if op == "status" {
  out["state"] = snapshot()
  emit(true, "status")
}

guard originalFront != bundle, frontmost() == originalFront, !gemini.isActive else { emit(false, "gemini-foreground") }
let before = snapshot()
out["before"] = before
guard before["running"] as? Bool == false else { emit(false, "gemini-busy") }
guard before["dialog"] as? Bool == false else { emit(false, "gemini-dialog") }
guard before["draftEmpty"] as? Bool == true else { emit(false, "draft-present") }

// 1. A new conversation: the mode toggle exists only there.
if assignToggle(elements()) == nil {
  let buttons = elements().filter { role($0) == "AXButton" && str($0, "AXHelp").contains("⇧⌘O") && flag($0, "AXEnabled") }
  let labelled = buttons.filter { b in let d = str(b, "AXDescription"); return !d.isEmpty && str(b, "AXHelp").hasPrefix(d) }
  guard let button = labelled.first ?? buttons.first else { emit(false, "no-new-chat-button") }
  out["pressNew"] = press(button)
  guard waitFor(5, { assignToggle(elements()) != nil }) else { out["after"] = snapshot(); emit(false, "new-chat-failed") }
}
// 2. Task mode.
if let toggle = assignToggle(elements()), !flag(toggle, "AXSelected") {
  out["pressTask"] = press(toggle)
  guard waitFor(3, { assignToggle(elements()).map { flag($0, "AXSelected") } ?? false }) else {
    out["after"] = snapshot(); emit(false, "task-mode-failed")
  }
}
let boxes = composers(elements())
guard boxes.count == 1, str(boxes[0], "AXValue").isEmpty else { out["after"] = snapshot(); emit(false, "composer-not-found") }
let composer = boxes[0]
func clear() { _ = AXUIElementSetAttributeValue(composer, "AXValue" as CFString, "" as CFString) }

// 3. Fill without the clipboard or keystrokes.
out["setValue"] = AXUIElementSetAttributeValue(composer, "AXValue" as CFString, messageText as CFString).rawValue
guard waitFor(8, { str(composer, "AXValue") == messageText && elements().contains { ident($0) == "send_button" } }) else {
  clear(); out["after"] = snapshot(); emit(false, "fill-failed")
}
let sends = elements().filter { ident($0) == "send_button" }
guard sends.count == 1, flag(sends[0], "AXEnabled"), assignToggle(elements()).map({ flag($0, "AXSelected") }) ?? false,
      frontmost() == originalFront, !gemini.isActive else {
  clear(); out["after"] = snapshot(); emit(false, "pre-send-check")
}
if op == "probe" {
  clear()
  _ = waitFor(2) { str(composer, "AXValue").isEmpty }
  out["after"] = snapshot()
  out["frontSame"] = frontmost() == originalFront
  out["clipboardSame"] = NSPasteboard.general.changeCount == clipboard
  emit(true, "probe-ok")
}

// 4. Single shot: claim the request before pressing, so no command can send it twice.
let fd = open(lockPath, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
guard fd >= 0 else {
  let code = errno
  clear()
  if code == EEXIST { resultPath = nil }
  emit(false, code == EEXIST ? "already-attempted" : "lock-failed")
}
let stamp = ISO8601DateFormatter().string(from: Date())
_ = stamp.withCString { write(fd, $0, strlen($0)) }
close(fd)
out["sentAt"] = stamp
out["press"] = press(sends[0])

// 5. Confirm the Task started; never send again either way.
let started = waitFor(10) {
  let items = elements()
  return items.contains { ident($0) == "stop_button" } || assignToggle(items) == nil
}
out["after"] = snapshot()
out["frontSame"] = frontmost() == originalFront
out["clipboardSame"] = NSPasteboard.general.changeCount == clipboard
emit(true, started ? "sent" : "sent-unconfirmed")
