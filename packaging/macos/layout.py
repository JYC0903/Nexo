# Settings loaded by dmgbuild; all paths are supplied by the local build.
import os
from pathlib import Path
root = Path(os.environ['NEXO_DMG_STAGE'])
format = 'UDZO'
filesystem = 'HFS+'
files = [str(root / 'Nexo.app')]
symlinks = {'Applications': '/Applications'}
background = str(root / 'installer.png')
icon = str(root / 'Nexo.app/Contents/Resources/Nexo.icns')
window_rect = ((170, 120), (640, 432))
icon_locations = {'Nexo.app': (166, 211), 'Applications': (474, 211)}
icon_size = 120
text_size = 12
show_icon_preview = False
