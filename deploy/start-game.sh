#!/bin/sh
set -eu
node --import tsx server/src/tools/gm.ts init-world --no-invites
exec node --import tsx server/src/main.ts
