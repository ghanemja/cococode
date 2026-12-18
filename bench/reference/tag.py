from build123d import *

length = 50   # [30:80]
width = 25    # [15:40]
thick = 3     # [1.5:5]
hole = 5      # [3:8]
corner = 5    # [1:10]

with BuildPart() as p:
    with BuildSketch():
        RectangleRounded(length, width, corner)
    extrude(amount=thick)
    with Locations((-length / 2 + 7, 0, thick)):
        Hole(radius=hole / 2)
result = p.part
