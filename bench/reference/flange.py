from build123d import *

diameter = 40   # [20:100]
thickness = 5   # [2:15]
centre = 10     # [4:30]
bolt = 4        # [2:8]
circle = 30     # [10:90]

with BuildPart() as p:
    Cylinder(diameter / 2, thickness)
    Hole(radius=centre / 2)
    with Locations((0, 0, thickness / 2)):
        with PolarLocations(circle / 2, 4):
            Hole(radius=bolt / 2)
result = p.part
