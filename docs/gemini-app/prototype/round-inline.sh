#!/bin/zsh
# usage: round-inline.sh <requestId> — sends the FULL Markdown material as the user message of a NEW
# Gemini Task (so no instructions travel through an MCP tool result); MCP is used only for submit_turn.
set -eu
cd /private/tmp/claude-gemini-plan
rid=$1
H=$PWD/bench/data/handoff
[ -f "$H/$rid.md" ] || { echo "no taskFile for $rid"; exit 1; }
nonce="CHK-$(openssl rand -hex 4 | tr a-f A-F)"
node -e 'const [rid,h,n]=process.argv.slice(1);require("fs").writeFileSync("queue/active.json",JSON.stringify({requestId:rid,taskFile:h+"/"+rid+".md",outFile:h+"/"+rid+".out.md",nonce:n}),{mode:0o600})' "$rid" "$H" "$nonce"
{
  echo "# 酒馆写作请求 $rid"
  echo
  echo "本条消息就是完整的写作材料。按「写作材料」的要求只创作一楼正文，然后调用 tavern-probe 的 submit_turn 提交：turn 填 1；answer 的第一行只写文末校验码，从第二行起写完整正文原文（保留材料要求的标签，不加代码块围栏，不附加解释）。除 submit_turn 外不要使用任何工具、文件、应用或网络。提交后只回复工具回执。"
  echo
  echo "## 写作材料"
  echo
  cat "$H/$rid.md"
  echo
  echo "---"
  echo "本轮校验码：$nonce"
} > "queue/$rid.msg"
echo "armed(inline) $rid nonce=$nonce chars=$(wc -m < queue/$rid.msg) at $(date +%T)"
./gemini-ax send --request "$rid" --message-file "queue/$rid.msg" --lock "queue/$rid.attempt"
