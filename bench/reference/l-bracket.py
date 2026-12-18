from build123d import *

leg = 40        # [20:80] length of each leg from the outside corner
width = 30      # [15:60]
thick = 3       # [2:6]
hole = 4.5      # [3:6]

base = Box(leg, width, thick, align=(Align.MIN, Align.MIN, Align.MIN))
upright = Box(thick, width, leg, align=(Align.MIN, Align.MIN, Align.MIN))
part = base + upright
# two holes per leg, side by side across the width, in the middle of the free length
for y in (8, 22):
    part -= Pos(thick + (leg - thick) / 2, y, 0) * Cylinder(hole / 2, 3 * thick)
    part -= Pos(0, y, thick + (leg - thick) / 2) * Rot(0, 90, 0) * Cylinder(hole / 2, 3 * thick)
result = part
