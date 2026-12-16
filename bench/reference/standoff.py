from build123d import *

flats = 10     # [5:20]
height = 20    # [5:60]
hole = 3.2     # [2:8]

with BuildPart() as p:
    with BuildSketch():
        RegularPolygon(flats / 2, 6, major_radius=False)
    extrude(amount=height)
    Hole(radius=hole / 2)
result = p.part
