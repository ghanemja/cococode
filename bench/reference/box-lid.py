from build123d import *

length = 70      # [40:150] outside
width = 50       # [30:120]
height = 30      # [15:80] box, without the lid
wall = 2         # [1.6:4]
lid_t = 2        # [1.6:4]
lip = 3          # [2:6] lip depth into the box
gap = 0.2        # [0.1:0.5] clearance per side between lip and walls

box = Box(length, width, height, align=(Align.CENTER, Align.CENTER, Align.MIN))
box -= Pos(0, 0, wall) * Box(length - 2 * wall, width - 2 * wall, height, align=(Align.CENTER, Align.CENTER, Align.MIN))

lid = Pos(0, 0, height) * Box(length, width, lid_t, align=(Align.CENTER, Align.CENTER, Align.MIN))
ring_l, ring_w = length - 2 * (wall + gap), width - 2 * (wall + gap)
ring = Box(ring_l, ring_w, lip, align=(Align.CENTER, Align.CENTER, Align.MAX)) - Box(ring_l - 2 * 1.6, ring_w - 2 * 1.6, lip, align=(Align.CENTER, Align.CENTER, Align.MAX))
lid += Pos(0, 0, height) * ring
result = {"box": box, "lid": lid}
