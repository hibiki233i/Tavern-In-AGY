import AppKit
import ApplicationServices
let ident = "com.google.GeminiMacOS"
let targetTitle="MCP 长等待测试任务"
func stop(_ reason:String)->Never {print("STOP",reason);exit(2)}
let apps=NSRunningApplication.runningApplications(withBundleIdentifier:ident)
func front()->String { NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "unknown" }
print("trusted",AXIsProcessTrusted(),"instances",apps.count,"active",front())
guard AXIsProcessTrusted(), apps.count==1 else {stop("no access or no unique instance")}
typealias AX = AXUIElement
let app=AXUIElementCreateApplication(apps[0].processIdentifier)
func attr(_ el:AX,_ name:String)->CFTypeRef? {
 var x:CFTypeRef?
 return AXUIElementCopyAttributeValue(el,name as CFString,&x) == .success ? x : nil
}
func field(_ el:AX,_ name:String)->String { attr(el,name) as? String ?? "" }
func list(_ el:AX, _ name:String="AXChildren")->[AX] {attr(el,name) as? [AX] ?? []}
let wins=list(app,"AXWindows")
print("windows",wins.count,"hidden",apps[0].isHidden)
for x in wins{print("window",field(x,"AXSubrole"),"targetTitle",field(x,"AXTitle").contains(targetTitle),"hasTitle",!field(x,"AXTitle").isEmpty,"main",attr(x,"AXMain") as? Bool ?? false)}
let standard=wins.filter{field($0,"AXSubrole")=="AXStandardWindow" && field($0,"AXTitle").contains(targetTitle)}
guard standard.count==1 else {stop("standard count")}
let w=standard[0]
func role(_ x:AX)->String {field(x,"AXRole")}
func id(_ x:AX)->String {field(x,"AXIdentifier")}
func current()->Bool {field(w,"AXTitle")=="Gemini - "+targetTitle}
func all(_ el:AX,_ d:Int=0)->[AX]{
 if d>19{return []}
 return [el]+list(el).flatMap{all($0,d+1)}
}
let items=all(w)
print("target",current(),"minimized",attr(w,"AXMinimized") as? Bool ?? false,"elements",items.count)
func matches(_ x:AX)->Bool {["AXDescription","AXTitle","AXValue"].contains{field(x,$0)==targetTitle}}
func canSet(_ x:AX,_ key:String)->Bool {var b:DarwinBoolean=false;return AXUIElementIsAttributeSettable(x,key as CFString,&b) == .success && b.boolValue}
func actions(_ x:AX)->[String]{var a:CFArray?;AXUIElementCopyActionNames(x,&a);return a as? [String] ?? []}
let known=["send_button","stop_button","mic_button","chat-input-mode-assign","chat-input-mode-ask","sidebar_header_search","chat.turnNavigationScrubber"]
for x in items where matches(x) || known.contains(id(x)) || role(x)=="AXTextArea" && canSet(x,"AXValue") || field(x,"AXDescription")=="发起新对话" {
 print(role(x), known.contains(id(x)) ? id(x) : (matches(x) ? "TARGET" : "field/button"),"valueWritable",canSet(x,"AXValue"),"selectedWritable",canSet(x,"AXSelected"),"actions",actions(x),"empty",field(x,"AXValue").isEmpty)
}
let marker="AX-WAKE-7KC9"
let knownText=items.filter{["AXHeading","AXStaticText","AXTextArea","AXGroup","AXButton"].contains(role($0))}.map{e in ["AXTitle","AXValue","AXDescription"].map{field(e,$0)}.joined(separator:" ")}
print("taskProof",knownText.contains{$0.contains("开始一组新的分段等待测试")},"lastReceipt",knownText.contains{$0.contains("DONE: 2/2 accepted")},"alreadySent",knownText.contains{$0.contains(marker)})
print("labels",items.filter{role($0)=="AXTextArea" && canSet($0,"AXValue")}.map{field($0,"AXDescription").prefix(16)})
let op=CommandLine.arguments.dropFirst().first ?? "inspect"
let original=front()
let pb=NSPasteboard.general.changeCount
func checkFocus(){
 print("frontNow",front(),"sameFront",original==front(),"clipboardUnchanged",NSPasteboard.general.changeCount==pb,"GeminiActive",apps[0].isActive)
}
func element(_ a:[AX],_ check:(AX)->Bool)->AX {
 let xs=a.filter(check);guard xs.count==1 else{stop("not unique: "+String(xs.count))};return xs[0]
}
func writer()->AX {element(all(w)){role($0)=="AXTextArea" && canSet($0,"AXValue") && field($0,"AXDescription")=="接下来做什么？"}}
func validate(){
 guard current(),knownText.contains(where:{$0.contains("开始一组新的分段等待测试")}),knownText.contains(where:{$0.contains("DONE: 2/2 accepted")}), !knownText.contains(where:{$0.contains(marker)}),!all(w).contains(where:{id($0)=="stop_button" || role($0)=="AXSheet"}), field(writer(),"AXValue")=="" else {stop("unexpected task, active task or draft")}
}
func fill(_ e:AX,_ v:String) {
 let err=AXUIElementSetAttributeValue(e,"AXValue" as CFString,v as CFString)
 print("setValue",err.rawValue)
 Thread.sleep(forTimeInterval:0.45)
}
if op=="draft"{
 validate()
 let s="本地草稿检测 AX-DRAFT-7KC9"
 let e=writer()
 fill(e,s)
 let same=field(e,"AXValue")==s
 print("draftMatched",same,"sendCount", all(w).filter{id($0)=="send_button"}.count)
 checkFocus()
 if current(),same {fill(e,"")}
 print("emptyAgain",field(e,"AXValue")=="","sendAfterClear",all(w).filter{id($0)=="send_button"}.count)
 checkFocus()
}
func press(_ e:AX){
 print("press",AXUIElementPerformAction(e,"AXPress" as CFString).rawValue)
 Thread.sleep(forTimeInterval:0.85)
 checkFocus()
}
func overview(){
 let a=all(w)
 print("atTarget",current(),"atNew",field(w,"AXTitle")=="Gemini - 新对话","targetButton",a.filter{matches($0)}.count,"newTaskButton",a.contains{id($0)=="chat-input-mode-assign"},"taskComposer",a.contains{field($0,"AXDescription")=="分配任务"},"chatComposer",a.contains{field($0,"AXDescription")=="问问 Gemini"})
}
if op=="switch"{
 validate()
 guard items.filter({matches($0)}).count==1 else{stop("ambiguous target")}
 press(element(items){role($0)=="AXButton" && field($0,"AXDescription")=="发起新对话"})
 overview()
 if field(w,"AXTitle")=="Gemini - 新对话", !all(w).contains(where:{role($0)=="AXTextArea" && !field($0,"AXValue").isEmpty}) {
  if let toggle=all(w).first(where:{id($0)=="chat-input-mode-assign"}){
   press(toggle)
   overview()
  }
  if field(w,"AXTitle")=="Gemini - 新对话", !all(w).contains(where:{id($0)=="send_button" || id($0)=="stop_button"}){
   press(element(all(w)){role($0)=="AXButton" && matches($0)})
   overview()
  }
 }
}
let prompt="AX-WAKE-7KC9 新的单轮唤醒测试。只调用 tavern-probe 的 wait_turn 一次取当前算术题，用 submit_turn 提交返回的 turn 数字和计算结果 answer 字符串，然后立即停止，只回复实际工具回执。禁止用其他应用、文件、命令、网络或定时计划。若失败请直接报告。"
func result(){
 let a=all(w)
 let parts=a.filter{["AXHeading","AXStaticText","AXTextArea","AXGroup","AXButton"].contains(role($0))}.map{e in ["AXTitle","AXValue","AXDescription"].map{field(e,$0)}.joined(separator:" ")}
 print("target",current(),"submittedHeadings",a.filter{r in role(r)=="AXHeading" && ["AXValue","AXTitle","AXDescription"].contains(where:{k in field(r,k).contains(marker)})}.count,"promptPresent",parts.contains{$0.contains(marker)},"running",a.contains{id($0)=="stop_button"},"receipt",parts.contains{$0.contains("WX-5832")},"permissionPrompt",parts.contains{$0.contains("要运行“")})
 checkFocus()
}
if op=="send-once"{
 validate()
 let e=writer()
 guard original != ident, original != "unknown", !apps[0].isActive else{stop("foreground")}
 let lock="/private/tmp/tavern-probe.JUkyH9cR/wake.attempt"
 if FileManager.default.fileExists(atPath:lock){stop("already attempted")}
 fill(e,prompt)
 let sendButton=element(all(w)){id($0)=="send_button"}
 guard current(),CFEqual(writer(),e),field(e,"AXValue")==prompt,front()==original,!apps[0].isActive,attr(sendButton,"AXEnabled") as? Bool == true, !all(w).contains(where:{id($0)=="stop_button" || role($0)=="AXSheet"}) else {stop("state changed")}
 try Data("single test".utf8).write(to:URL(fileURLWithPath:lock),options:.withoutOverwriting)
 print("sendAt",Date())
 press(sendButton)
 result()
}
if op=="result"{result()}
