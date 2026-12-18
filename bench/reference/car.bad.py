# Wrong on purpose: a block the size of the car, with wheels stuck on; no cabin, no shape.
from build123d import *

car = Pos(60, 0, 22) * Box(120, 46, 34)
for ax in (25, 95):
    for s in (-1, 1):
        car += Pos(ax, s * 21, 11) * Rot(90, 0, 0) * Cylinder(11, 8)
result = car
