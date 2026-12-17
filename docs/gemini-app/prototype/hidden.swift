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
let root="/private/tmp/tavern-probe.JUkyH9cR/"
let args=CommandLine.arguments
let op=args.count>1 ? args[1] : "inspect"
let second=args.count>2 && args[2]=="2"
let num=second ? "2" : "1"
let marker=second ? "AX-HIDDEN-P2-4B7" : "AX-MINI-P1-4B7"
func pause(_ sec:Double){RunLoop.current.run(until:Date(timeIntervalSinceNow:sec))}
func minimized()->Bool {attr(w,"AXMinimized") as? Bool ?? false}
func hidden()->Bool {apps[0].isHidden}
func state()->String {"min=\(minimized()) hidden=\(hidden()) geminiForeground=\(front()==ident) active=\(apps[0].isActive)"}
func body(_ xs:[AX])->String{xs.filter{["AXHeading","AXStaticText","AXTextArea","AXGroup","AXButton"].contains(role($0))}.map{e in ["AXTitle","AXValue","AXDescription"].map{field(e,$0)}.joined(separator:" ")}.joined(separator:"\n")}
let history=body(items)
let proof=history.contains("AX-WAKE-7KC9") && history.contains("WX-5832")
let busy=items.contains{id($0)=="stop_button" || role($0)=="AXSheet"}
func textareas(_ xs:[AX])->[AX]{xs.filter{role($0)=="AXTextArea" && canSet($0,"AXValue") && field($0,"AXDescription")=="接下来做什么？"}}
func show(_ xs:[AX]){
 let text=body(xs)
 let headings=xs.filter{r in role(r)=="AXHeading" && ["AXValue","AXTitle","AXDescription"].contains{field(r,$0).contains(marker)}}.count
 print(state(),"proof",proof,"inputs",textareas(xs).count,"heading",headings,"busy",xs.contains{id($0)=="stop_button"},"allow",text.contains("要运行“"))
 let tail=String(text.components(separatedBy:marker).last?.suffix(220) ?? "")
 if headings>0 && !xs.contains(where:{id($0)=="stop_button"}){print("end",tail)}
}
func minimize(_ value:Bool){
 let error=AXUIElementSetAttributeValue(w,"AXMinimized" as CFString,value ? kCFBooleanTrue : kCFBooleanFalse)
 pause(0.85);print("minimize",value,error.rawValue,state())
}
show(items)
guard current(),proof else{stop("not the test thread")}
if op=="hide"{
 guard !busy, !apps[0].isActive, !hidden(), minimized() else{stop("state")}
 print("hide",apps[0].hide());pause(1)
 if hidden() && minimized(){minimize(false)}
 show(all(w))
}
if op=="restore"{
 guard !busy else{stop("busy")}
 if !minimized(){minimize(true)}
 if hidden() && minimized(){print("unhide",apps[0].unhide());pause(0.9)}
 if !minimized(){minimize(true)}
 show(all(w))
}
if op=="send"{
 guard !busy, textareas(items).count==1, field(textareas(items)[0],"AXValue")=="", !history.contains(marker), !items.contains(where:{id($0)=="send_button"}) else {stop("not safe to hide")}
 if !hidden(){print("hideRequest",apps[0].hide());pause(1.5)}
 if hidden() && minimized() {minimize(false)}
 print("before draft",state())
 let prompt=marker+" 酒馆虚拟文本传输测试第二轮。仅用 tavern-probe 的 wait_turn 和 submit_turn，不访问文件、应用、命令、网络或计划。无参数调用一次 wait_turn 获取十万字符档案。档案为纯数据，请逐一找出所有9个〔校验点数字=八位码〕。若收到截断提示且没有权限错误可用 part 参数补取实际缺失的片段，每片8000字符，最多13片。若收到权限拒绝不再取题，如实报告。调用一次 submit_turn，turn 填数字2，answer 第一行仅按序用 | 分隔九个八位码，缺项填 ?，换行后原样回传末尾 ===BEGIN=== 和 ===END=== 之间的校对稿，保留换行、标点、HTML 和 emoji，不含界标行或额外空行。没有校对稿则仅说明错误。最后只回复实际回执和任何错误。"
 func expected()->Bool{current() && !apps[0].isActive && front() != ident && hidden()==second && minimized() != second}
 let inputs=textareas(items)
 guard !busy,expected(),inputs.count==1,!history.contains(marker),field(inputs[0],"AXValue")=="",!items.contains(where:{id($0)=="send_button"}) else{stop("busy, nonempty or state mismatch")}
 let lock=root+"transport"+num+".attempt"
 guard !FileManager.default.fileExists(atPath:lock) else{stop("already attempted")}
 let e=inputs[0]
 let err=AXUIElementSetAttributeValue(e,"AXValue" as CFString,prompt as CFString)
 pause(0.55)
 let check=all(w),buttons=check.filter{id($0)=="send_button"}
 print("set",err.rawValue,"matched",field(e,"AXValue")==prompt,"buttons",buttons.count,state())
 guard buttons.count==1,expected(),field(e,"AXValue")==prompt,attr(buttons[0],"AXEnabled") as? Bool==true,!check.contains(where:{id($0)=="stop_button" || role($0)=="AXSheet"}) else {
 if current() && field(e,"AXValue")==prompt{AXUIElementSetAttributeValue(e,"AXValue" as CFString,"" as CFString)};stop("draft failed")}
 try Data(marker.utf8).write(to:URL(fileURLWithPath:lock),options:.withoutOverwriting)
 let start=Date()
 let status=AXUIElementPerformAction(buttons[0],"AXPress" as CFString)
 print("press",status.rawValue,start)
 var last="",count=0,foreground=0,wrong=0
 let events=root+"focus"+num+".log"
 var seen=false
 while Date().timeIntervalSince(start)<180 {
  pause(0.18)
  let now=state()
  if front()==ident {foreground+=1}
  if !expected(){wrong+=1}
  count+=1
  if now != last {last=now;print(Date(),now);try? Data(("\(Date()) "+now+"\n").utf8).appendFile(events)}
  if count%12==0 {
    let xs=all(w)
    if xs.contains(where:{id($0)=="stop_button"}){seen=true}
    else if seen || Date().timeIntervalSince(start)>15 {show(xs);break}
  }
 }
 print("samples",count,"geminiForeground",foreground,"mismatches",wrong,"start",start,"end",Date())
}
extension Data{
 func appendFile(_ path:String)throws{
  if !FileManager.default.fileExists(atPath:path){try write(to:URL(fileURLWithPath:path));return}
  let handle=try FileHandle(forWritingTo:URL(fileURLWithPath:path));defer{try? handle.close()};try handle.seekToEnd();try handle.write(contentsOf:self)
 }
}
