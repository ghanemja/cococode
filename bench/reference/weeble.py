from build123d import *

radius = 25      # [15:40] of the round bottom
height = 80      # [50:120]
wall = 2         # [1.2:3]
ballast_h = 12   # [6:20] steel ballast depth in the bottom

def solid(r, h):
    # a cylinder standing on a hemisphere whose lowest point is at z = 0
    return Pos(0, 0, radius) * (Sphere(r) + Cylinder(r, h - radius, align=(Align.CENTER, Align.CENTER, Align.MIN)))

outer = solid(radius, height) - Pos(0, 0, -50) * Box(200, 200, 100)
inner = solid(radius - wall, height - wall)
shell = outer - inner
# the ballast fills the bottom of the cavity, touching the shell
ballast = inner & Box(4 * radius, 4 * radius, wall + ballast_h, align=(Align.CENTER, Align.CENTER, Align.MIN))
result = {"shell": shell, "ballast": ballast}
