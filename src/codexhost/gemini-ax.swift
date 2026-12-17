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
//   gemini-ax check --request <id> --handoff <dir>
//     Read-only: is the request's own conversation on screen, and is its Task still running?
//     Never unhides or reopens Gemini. The answer goes to <dir>/<id>.check.json.
//   gemini-ax stop --request <id> [--conversation <sidebar id>]
//     Presses stop on that request's Task. It may open the conversation from the sidebar, but only
//     while Gemini is in the background with no draft, and it never touches another conversation.
//
// Controls are found by identifier (send_button, stop_button, chat-input-mode-assign,
// sidebar.conversation.*) or by the ⇧⌘O shortcut in the new-chat button's help text, so a translated
// Gemini UI still works. A conversation is ours when its first message, which Gemini also uses as the
// window title and the sidebar label, carries "酒馆写作请求 <id>".
import AppKit
import ApplicationServices
import Darwin
import Foundation

let helperVersion = 3
let bundle = "com.google.GeminiMacOS"
let keyPattern = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
let marker = "酒馆写作请求 "
typealias AX = AXUIElement
var out: [String: Any] = ["version": helperVersion]
var resultPath: String?
var receipt = ""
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
  if !receipt.isEmpty {
    print("[TAVERN_GEMINI_SENT] turnKey=\(receipt) status=\(ok ? "sent" : "failed") stage=\(stage)")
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
/** The request id a text names as "酒馆写作请求 <id>", if any. */
func tavernKey(_ text: String) -> String? {
  guard let range = text.range(of: marker + keyPattern, options: .regularExpression) else { return nil }
  return String(text[range].dropFirst(marker.count))
}
/**
 * Our own message, untouched: Gemini puts it back into the composer when its Task is stopped. It names
 * a request and still ends with its receipt code, so clearing it never loses anything a person typed.
 */
func isLeftover(_ text: String) -> Bool {
  tavernKey(text) != nil && text.range(of: "本轮校验码：TS-[0-9A-F]{12}\\s*$", options: .regularExpression) != nil
}
func isKey(_ value: String) -> Bool { value.range(of: "^" + keyPattern + "$", options: .regularExpression) != nil }
func privateDir(_ dir: String) -> Bool {
  var info = stat()
  return dir.hasPrefix("/") && lstat(dir, &info) == 0 && (info.st_mode & S_IFMT) == S_IFDIR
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
var requestId = ""
var conversationId = ""
switch op {
case "send", "check":
  let id = option("--request") ?? ""
  guard isKey(id) else { emit(false, "bad-request") }
  requestId = id
  let dir = option("--handoff") ?? ""
  guard privateDir(dir) else { emit(false, "bad-handoff") }
  if op == "check" {
    resultPath = dir + "/" + id + ".check.json"
    break
  }
  receipt = id
  resultPath = dir + "/" + id + ".ax.json"
  lockPath = dir + "/" + id + ".lock"
  if FileManager.default.fileExists(atPath: lockPath) { resultPath = nil; emit(false, "already-attempted") }
  guard let text = try? String(contentsOfFile: dir + "/" + id + ".md", encoding: .utf8),
        text.contains(id), text.count <= 400_000 else { emit(false, "bad-message") }
  messageText = text
case "stop":
  let id = option("--request") ?? ""
  guard isKey(id) else { emit(false, "bad-request") }
  requestId = id
  conversationId = option("--conversation") ?? ""
  guard conversationId.isEmpty || conversationId.range(of: "^sidebar\\.conversation\\.[A-Za-z0-9_-]{1,80}$",
    options: .regularExpression) != nil else { emit(false, "bad-conversation") }
case "probe":
  messageText = "酒馆书房连接测试（不会发送）"
case "status":
  break
default:
  emit(false, "bad-command")
}
if !requestId.isEmpty { out["request"] = requestId }
// check only looks: it never unhides, reopens or presses anything.
let acting = op != "status" && op != "check"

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

/** Hides Gemini again once an unhide has landed. hide() and unhide() answer false on recent macOS even
 *  when they work, so only the state they leave counts. */
func restoreHidden() {
  _ = waitFor(2) { !gemini.isHidden }
  for _ in 0..<2 where !gemini.isHidden {
    _ = gemini.hide()
    if waitFor(2, { gemini.isHidden }) { break }
  }
  out["rehide"] = gemini.isHidden
}
// A hidden app sometimes shows no windows to a new process. Only then unhide it, without activating, and
// hide it again after: once the unhide has landed, or a quick command would hide it too early.
if gemini.isHidden && acting && windows().isEmpty {
  _ = gemini.unhide()
  cleanup = restoreHidden
  out["unhide"] = waitFor(2) { !windows().isEmpty }
}
// A closed window, which Gemini also reports as hidden: the reopen event a Dock click sends brings one back.
// Gemini answers it by activating itself whatever the request says, so the focus goes straight back to
// the app that had it, and Gemini is hidden again after, as a closed window left it.
if windows().isEmpty && acting, let url = gemini.bundleURL {
  let config = NSWorkspace.OpenConfiguration()
  config.activates = false
  config.addsToRecentItems = false
  var opened = false
  NSWorkspace.shared.openApplication(at: url, configuration: config) { _, error in
    out["reopen"] = error == nil
    opened = true
  }
  cleanup = restoreHidden
  _ = waitFor(5) { opened && !windows().isEmpty }
  if originalFront != bundle && (gemini.isActive || frontmost() == bundle),
     let previous = NSRunningApplication.runningApplications(withBundleIdentifier: originalFront).first {
    _ = previous.activate(options: [])
    out["refocus"] = waitFor(2) { !gemini.isActive && frontmost() == originalFront }
  }
}
let all = windows()
out["windows"] = all.count
guard let window = all.first(where: { flag($0, "AXMain") }) ?? all.first else {
  emit(!acting, acting ? "no-window" : op == "check" ? (gemini.isHidden ? "hidden" : "no-window") : "status")
}
func elements() -> [AX] { walk(window) }
func composers(_ items: [AX]) -> [AX] { items.filter { role($0) == "AXTextArea" && settable($0, "AXValue") } }
/** A composer holding someone's own text; empty ones and our leftovers do not count. */
func drafted(_ box: AX) -> Bool { let text = str(box, "AXValue"); return !text.isEmpty && !isLeftover(text) }
/** Clears our leftover messages; reports whether any was there. */
func clearLeftovers(_ items: [AX]) -> Bool {
  let left = composers(items).filter { isLeftover(str($0, "AXValue")) }
  for box in left { _ = AXUIElementSetAttributeValue(box, "AXValue" as CFString, "" as CFString) }
  return !left.isEmpty && waitFor(2) { left.allSatisfy { str($0, "AXValue").isEmpty } }
}
func assignToggle(_ items: [AX]) -> AX? { items.first { ident($0) == "chat-input-mode-assign" } }
/** The tavern request the conversation on screen belongs to: the window title is its first message. */
func shownKey(_ items: [AX]? = nil) -> String? {
  if let key = tavernKey(str(window, "AXTitle")) { return key }
  // Fallback: the opening message's heading inside the conversation, never a sidebar label.
  for el in items ?? elements() where role(el) == "AXHeading" {
    if let key = tavernKey(str(el, "AXValue") + "\n" + str(el, "AXTitle") + "\n" + str(el, "AXDescription")) { return key }
  }
  return nil
}
func sidebarEntry(_ items: [AX], _ key: String) -> AX? {
  let entries = items.filter { ident($0).hasPrefix("sidebar.conversation.") }
  if !conversationId.isEmpty, let known = entries.first(where: { ident($0) == conversationId }) { return known }
  return entries.first { tavernKey(str($0, "AXDescription") + "\n" + str($0, "AXTitle")) == key }
}
func snapshot() -> [String: Any] {
  let items = elements()
  let boxes = composers(items)
  return [
    "minimized": flag(window, "AXMinimized"), "hidden": gemini.isHidden, "foreground": frontmost() == bundle,
    "running": items.contains { ident($0) == "stop_button" }, "dialog": items.contains { role($0) == "AXSheet" },
    "newChat": assignToggle(items) != nil, "taskMode": assignToggle(items).map { flag($0, "AXSelected") } ?? false,
    "composers": boxes.count, "draftEmpty": boxes.allSatisfy { str($0, "AXValue").isEmpty },
    "draftOwn": boxes.contains { drafted($0) },
    "tavern": shownKey(items) ?? "",
  ]
}

if op == "status" {
  out["state"] = snapshot()
  emit(true, "status")
}

if op == "check" {
  let items = elements()
  let shown = shownKey(items) == requestId
  let running = items.contains { ident($0) == "stop_button" }
  let now = Date().timeIntervalSince1970 * 1000
  out["at"] = now
  out["shown"] = shown
  out["running"] = running
  // Idle only counts while our own conversation is on screen; the first idle look starts the clock.
  if shown && !running {
    var since = now
    if let path = resultPath, let data = FileManager.default.contents(atPath: path),
       let last = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
       last["shown"] as? Bool == true, last["running"] as? Bool == false, let earlier = last["idleSince"] as? Double,
       earlier <= now { since = earlier }
    out["idleSince"] = since
  }
  emit(true, "checked")
}

if op == "stop" {
  var items = elements()
  if shownKey(items) != requestId {
    // Opening the conversation changes what Gemini shows, so only while nobody is looking or typing.
    guard originalFront != bundle, !gemini.isActive else { emit(false, "gemini-foreground") }
    guard !composers(items).contains(where: drafted) else { emit(false, "draft-present") }
    guard let entry = sidebarEntry(items, requestId) else { emit(false, "not-found") }
    out["conversation"] = ident(entry)
    out["pressOpen"] = press(entry)
    guard waitFor(5, { shownKey() == requestId }) else { emit(false, "open-failed") }
    items = elements()
  }
  guard let stop = items.first(where: { ident($0) == "stop_button" }) else { emit(true, "not-running") }
  out["press"] = press(stop)
  let done = waitFor(6) { !elements().contains { ident($0) == "stop_button" } }
  // Gemini hands the stopped message back to the composer; take it out so the next wake is not blocked.
  if done { out["clearedDraft"] = waitFor(3) { composers(elements()).contains { tavernKey(str($0, "AXValue")) == requestId } } &&
    clearLeftovers(elements()) }
  out["dialog"] = elements().contains { role($0) == "AXSheet" }
  out["frontSame"] = frontmost() == originalFront
  emit(done, done ? "stopped" : "stop-unconfirmed")
}

guard originalFront != bundle, frontmost() == originalFront, !gemini.isActive else { emit(false, "gemini-foreground") }
let before = snapshot()
out["before"] = before
// A running Task blocks the wake only when it is someone else's: an earlier tavern turn that is still
// talking (for example after it was stopped here) keeps running in the cloud from a new conversation.
if before["running"] as? Bool == true {
  guard let previous = before["tavern"] as? String, !previous.isEmpty, previous != requestId else { emit(false, "gemini-busy") }
  out["busyTavern"] = previous
}
guard before["dialog"] as? Bool == false else { emit(false, "gemini-dialog") }
guard before["draftOwn"] as? Bool == false else { emit(false, "draft-present") }
// A message an earlier stop handed back is ours to clear.
if before["draftEmpty"] as? Bool == false {
  out["clearedLeftover"] = clearLeftovers(elements())
  guard composers(elements()).allSatisfy({ str($0, "AXValue").isEmpty }) else { emit(false, "draft-present") }
}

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
// The sidebar entry lets stop find this Task again after someone opens another conversation.
_ = waitFor(3) {
  guard let entry = sidebarEntry(elements(), requestId) else { return false }
  out["conversation"] = ident(entry)
  return true
}
out["after"] = snapshot()
out["frontSame"] = frontmost() == originalFront
out["clipboardSame"] = NSPasteboard.general.changeCount == clipboard
emit(true, started ? "sent" : "sent-unconfirmed")
