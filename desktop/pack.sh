#!/bin/bash
# 배포용 dcast-desktop.zip 만들기 (node_modules 포함 → 사용자 PC에서 npm 필요 없음)
set -e
cd "$(dirname "$0")"
npm ci --omit=dev --silent
OUT=${1:-dcast-desktop.zip}
python3 - "$OUT" <<'PY'
import os, sys, zipfile
out = sys.argv[1]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for f in ['install-desktop.ps1', 'start-desktop.ps1']:
        z.write(f, 'dcast-desktop/' + f)
    z.write('README.md', 'dcast-desktop/사용법.md')
    for f in ['package.json', 'package-lock.json']:
        z.write(f, 'dcast-desktop/app/' + f)
    for top in ['src', 'node_modules']:
        for root, _, files in os.walk(top):
            for f in files:
                p = os.path.join(root, f)
                z.write(p, 'dcast-desktop/app/' + p)
print(out, os.path.getsize(out), 'bytes')
PY
