#!/bin/bash
# The image has no HTTP client, so this asks the health endpoint through a bash socket.
exec 3<>/dev/tcp/127.0.0.1/9000 || exit 1
printf 'GET /health/ready HTTP/1.0\r\n\r\n' >&3
answer="$(cat <&3)"
[[ "$answer" == *'200 OK'* ]]
