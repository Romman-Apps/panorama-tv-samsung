#!/usr/bin/env python3
"""Builds dist/panorama-tv-samsung.wgt (unsigned) from src/. Same source -> same bytes (fixed dates, order and
permissions: files 644, the js/ folder 755 with its own entry, which Samsung TVs need), so anyone can check the
release file:  python3 build.py   (prints the SHA-256)"""
import hashlib, os, zipfile

here = os.path.dirname(os.path.abspath(__file__))
src = os.path.join(here, 'src')
out = os.path.join(here, 'dist', 'panorama-tv-samsung.wgt')
os.makedirs(os.path.dirname(out), exist_ok=True)
names = []
for d, dirs, files in os.walk(src):
    dirs.sort()
    rel = os.path.relpath(d, src)
    if rel != '.':
        names.append(rel.replace(os.sep, '/') + '/')
    names += [os.path.join(rel, f).replace(os.sep, '/').lstrip('./') if rel != '.' else f for f in files if not f.startswith('.')]
names.sort()
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for n in names:
        info = zipfile.ZipInfo(n, (2026, 1, 1, 0, 0, 0))
        info.create_system = 3
        if n.endswith('/'):
            info.external_attr = (0o40755 << 16) | 0x10
            z.writestr(info, b'')
        else:
            info.external_attr = 0o100644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            with open(os.path.join(src, n), 'rb') as f:
                z.writestr(info, f.read())
print('Built', os.path.relpath(out, here))
print(hashlib.sha256(open(out, 'rb').read()).hexdigest())
