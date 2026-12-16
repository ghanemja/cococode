from build123d import *

width = 80     # [40:160]
depth = 50     # [30:100]
thickness = 6  # [2:20]
hole = 5.5     # [3:10]
inset = 10     # [5:20]

with BuildPart() as p:
    Box(width, depth, thickness)
    with Locations((0, 0, thickness / 2)):
        with GridLocations(width - 2 * inset, depth - 2 * inset, 2, 2):
            Hole(radius=hole / 2)
result = p.part
