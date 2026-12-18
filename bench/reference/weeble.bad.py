# Wrong on purpose: the ballast is at the top, so the toy falls over instead of righting itself.
from build123d import *

r, h, wall = 25, 80, 2
def solid(rr, hh):
    return Pos(0, 0, r) * (Sphere(rr) + Cylinder(rr, hh - r, align=(Align.CENTER, Align.CENTER, Align.MIN)))
outer = solid(r, h) - Pos(0, 0, -50) * Box(200, 200, 100)
inner = solid(r - wall, h - wall)
shell = outer - inner
ballast = inner & Pos(0, 0, h - wall - 12) * Box(100, 100, 12, align=(Align.CENTER, Align.CENTER, Align.MIN))
result = {"shell": shell, "ballast": ballast}
