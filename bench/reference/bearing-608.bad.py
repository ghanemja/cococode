# Wrong on purpose: the bearing seat is 0.4 mm oversize, so the bearing would spin in it.
from build123d import *

base_w = 10
block = Box(70, base_w, 6, align=(Align.CENTER, Align.MIN, Align.MIN))
block += Pos(0, 0, 20) * Rot(-90, 0, 0) * Cylinder(16, base_w, align=(Align.CENTER, Align.CENTER, Align.MIN))
block += Box(32, base_w, 20, align=(Align.CENTER, Align.MIN, Align.MIN))
block -= Pos(0, 0, 20) * Rot(-90, 0, 0) * Cylinder(22.4 / 2, 7, align=(Align.CENTER, Align.CENTER, Align.MIN))
block -= Pos(0, 0, 20) * Rot(-90, 0, 0) * Cylinder(8, 30)
for x in (-25, 25):
    block -= Pos(x, base_w / 2, 0) * Cylinder(2.75, 20)
result = block
