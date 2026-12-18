# Wrong on purpose: no pockets, so the plate is far over the weight limit.
from build123d import *

plate = Box(120, 80, 8, align=(Align.CENTER, Align.CENTER, Align.MIN))
for sx in (-1, 1):
    for sy in (-1, 1):
        plate -= Pos(sx * 50, sy * 30, 0) * Cylinder(3.3, 24)
result = plate
