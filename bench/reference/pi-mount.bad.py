# Wrong on purpose: the boss pattern is 58 x 46 mm instead of the Pi's 58 x 49.
from build123d import *

plate = Box(95, 66, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))
for x in (-29, 29):
    for y in (-23, 23):
        plate += Pos(x, y, 3) * Cylinder(3.75, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
        plate -= Pos(x, y, 3.5) * Cylinder(2.05, 6.5, align=(Align.CENTER, Align.CENTER, Align.MIN))
result = plate
