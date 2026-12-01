from pathlib import Path
import cairosvg
import json, re
from PIL import Image
p=Path(__file__).resolve().parents[1]
def render(src,dst,w=None,h=None):
    cairosvg.svg2png(url=str(src),write_to=str(dst),output_width=w,output_height=h)
t=json.loads((p/'tokens/tokens.json').read_text())
for folder in ['logos','app-icons','marketing','mascot','illustrations','patterns','tokens']:
    if not (p/folder).is_dir(): raise FileNotFoundError(folder)
(p/'tokens/theme.css').write_text('\n'.join(selector+' {\n'+''.join(f'  --{k}: {v};\n' for k,v in t[mode].items())+('  --radius: 0.625rem;\n  --font-sans: '+t['font']+';\n' if mode=='light' else '')+'}' for selector,mode in [(':root','light'),('.dark','dark')])+'\n')
(p/'tokens/brand.css').write_text(':root {\n'+''.join(f'  --tw-brand-{k}: {v};\n' for k,v in t['brand'].items())+'  --tw-brand-heading: '+t['fontHeading']+';\n  --tw-brand-body: '+t['font']+';\n}\n')
for f in (p/'logos').glob('*.svg'):
    render(f,f.with_suffix('.png'))
for n in [16,32,48,64,128,180,192,256,512,1024]:
    render(p/'logos/mark-primary.svg',p/f'app-icons/icon-{n}.png',n,n)
for n in [192,512]:
    render(p/'app-icons/maskable.svg',p/f'app-icons/maskable-{n}.png',n,n)
Image.open(p/'app-icons/icon-512.png').save(p/'app-icons/favicon.ico',sizes=[(16,16),(32,32),(48,48)])
for f in (p/'marketing').glob('*.svg'): render(f,f.with_suffix('.png'))
for folder in ['mascot','illustrations','patterns']:
    for f in (p/folder).glob('*.svg'):
        if 'animated' not in f.name: render(f,f.with_suffix('.png'))
render(p/'brand-board.svg',p/'brand-board.png')

for n in [24,36,48,72,96]:
    render(p/'app-icons/notification-badge.svg',p/f'app-icons/notification-badge-{n}.png',n,n)
for n in [24,32,48,64,192,512]:
    render(p/'logos/mark-dark.svg',p/f'app-icons/icon-dark-{n}.png',n,n)

exec(compile((p/"scripts/generate-extensions.py").read_text(), str(p/"scripts/generate-extensions.py"), "exec"))
