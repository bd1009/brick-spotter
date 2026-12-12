#!/usr/bin/env python3
"""Inline src/style.css, src/core.js and src/app.js into one self-contained index.html."""
import pathlib
src = pathlib.Path(__file__).parent / 'src'
html = (src / 'template.html').read_text()
for tag, name in (('/*STYLE*/', 'style.css'), ('/*CORE*/', 'core.js'), ('/*APP*/', 'app.js')):
    assert tag in html, tag
    html = html.replace(tag, (src / name).read_text())
(pathlib.Path(__file__).parent / 'index.html').write_text(html)
print('index.html', len(html), 'bytes')
