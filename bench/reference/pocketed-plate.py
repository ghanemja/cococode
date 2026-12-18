from build123d import *

length = 120     # [80:200]
width = 80       # [50:150]
thick = 8        # [5:15]
hole = 6.6       # M6 clearance
inset = 10       # hole centres from the edges
floor = 2        # [1.5:4] pocket floor
rib = 4          # [3:8] ribs between pockets
border = 6       # [4:10] solid rim, widened around the holes
pocket_r = 4     # [2:8] pocket corner radius (an end mill can cut it)

plate = Box(length, width, thick, align=(Align.CENTER, Align.CENTER, Align.MIN))
# four pockets from the top, leaving a rim, a cross of ribs and a boss around each hole
px = (length - 2 * border - rib) / 2
py = (width - 2 * border - rib) / 2
boss = Cylinder(inset + 2, thick)
for sx in (-1, 1):
    for sy in (-1, 1):
        with BuildSketch(Plane.XY.offset(floor)) as s:
            with Locations((sx * (rib + px) / 2, sy * (rib + py) / 2)):
                RectangleRounded(px, py, pocket_r)
        pocket = extrude(s.sketch, amount=thick)
        corner = Pos(sx * (length / 2 - inset), sy * (width / 2 - inset), thick / 2) * boss
        plate -= pocket - corner
for sx in (-1, 1):
    for sy in (-1, 1):
        plate -= Pos(sx * (length / 2 - inset), sy * (width / 2 - inset), 0) * Cylinder(hole / 2, 3 * thick)
result = plate
