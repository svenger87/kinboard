from pathlib import Path
import cairosvg
p=Path(__file__).resolve().parents[1]
def render(src,dest,width,height=None):
    dest.parent.mkdir(parents=True,exist_ok=True)
    cairosvg.svg2png(url=str(src),write_to=str(dest),output_width=width,output_height=height or width)
for n in [96,192,512,1024]: render(p/'shopping-pwa/shopping.svg',p/f'shopping-pwa/icon-shopping-{n}.png',n)
for n in [192,512]:
    render(p/'shopping-pwa/shopping-maskable.svg',p/f'shopping-pwa/icon-shopping-maskable-{n}.png',n)
    render(p/'shopping-pwa/shopping-dark.svg',p/f'shopping-pwa/icon-shopping-dark-{n}.png',n)
for name in ['app','homeassistant']:
    render(p/f'github/{name}/{name}-banner.svg',p/f'github/{name}/{name}-banner.png',1280,400)
for mode in ['light','dark']:
    name='icon' if mode=='light' else 'dark_icon'
    render(p/f'homeassistant/assets/icon-{mode}.svg',p/f'homeassistant/brand/{name}.png',256)
    render(p/f'homeassistant/assets/icon-{mode}.svg',p/f'homeassistant/brand/{name}@2x.png',512)
    logo='logo' if mode=='light' else 'dark_logo'
    render(p/f'homeassistant/assets/{logo}.svg',p/f'homeassistant/brand/{logo}.png',1024,256)
    render(p/f'homeassistant/assets/{logo}.svg',p/f'homeassistant/brand/{logo}@2x.png',2048,512)
