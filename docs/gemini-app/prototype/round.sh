#!/bin/zsh
# usage: round.sh <requestId>   — arms the bridge for the bench's pending turn and wakes a NEW Gemini Task.
set -eu
cd /private/tmp/claude-gemini-plan
rid=$1
H=$PWD/bench/data/handoff
[ -f "$H/$rid.md" ] || { echo "no taskFile for $rid"; exit 1; }
nonce="CHK-$(openssl rand -hex 4 | tr a-f A-F)"
node -e 'const [rid,h,n]=process.argv.slice(1);require("fs").writeFileSync("queue/active.json",JSON.stringify({requestId:rid,taskFile:h+"/"+rid+".md",outFile:h+"/"+rid+".out.md",nonce:n}),{mode:0o600})' "$rid" "$H" "$nonce"
cat > "queue/$rid.msg" <<EOF
酒馆写作请求 $rid：请调用 tavern-probe 的 wait_turn（request_id=$rid）读取本轮 Markdown 写作材料，务必读到末尾的校验码；按材料要求创作一楼正文后，用 submit_turn 提交（request_id、receipt_code、content）。除这两个工具外不要使用任何其他工具、文件、应用或网络。提交后只回复工具回执。
EOF
echo "armed $rid nonce=$nonce at $(date +%T)"
./gemini-ax send --request "$rid" --message-file "queue/$rid.msg" --lock "queue/$rid.attempt"
