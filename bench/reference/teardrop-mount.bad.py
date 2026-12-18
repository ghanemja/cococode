# Wrong on purpose: a plain round hole, which needs support across its top half.
from build123d import *

block = Box(40, 20, 30, align=(Align.CENTER, Align.CENTER, Align.MIN))
result = block - Pos(0, 0, 15) * Rot(0, 90, 0) * Cylinder(4, 50)
