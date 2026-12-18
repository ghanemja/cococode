from build123d import *

length = 120     # [80:200] pivot to handle hole
pivot = 8        # pivot pin hole
pin = 6          # handle pin hole
root_w = 26      # [18:40] width around the pivot
end_w = 16       # [10:30] width at the handle
thick = 6        # [4:12]

with BuildPart() as p:
    with BuildSketch():
        Circle(root_w / 2)
        with Locations((length, 0)):
            Circle(end_w / 2)
        Polygon((0, root_w / 2), (length, end_w / 2), (length, -end_w / 2), (0, -root_w / 2), align=None)
    extrude(amount=thick)
    Hole(radius=pivot / 2)
    with Locations((length, 0, thick)):
        Hole(radius=pin / 2)
result = p.part
